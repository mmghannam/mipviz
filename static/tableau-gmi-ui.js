// A separate workspace combines equalities, rather than inequality-side aggregates.
const tableauGmiRows = new Map();
const tableauGmiPanel = document.createElement('section');
tableauGmiPanel.id = 'tableau-gmi';
document.getElementById('tableau-browser').appendChild(tableauGmiPanel);
let tableauGmiStrengthen = true;
let tableauGmiCut = null;
function resetTableauGmi() {
    tableauGmiRows.clear();
    tableauGmiCut = null;
    tableauGmiPanel.innerHTML = '';
}
function addTableauGmiRow(result) {
    if (tableauGmiRows.size && TableauGmi.signature(tableauGmiRows.values().next().value.result) !== TableauGmi.signature(result)) {
        showToast('This row belongs to a different basis. Clear the GMI rows before adding it.');
        return;
    }
    if (!tableauGmiRows.has(result.selected)) tableauGmiRows.set(result.selected,{result:structuredClone(result),weight:1});
    renderTableauGmi();
    tableauGmiPanel.scrollIntoView({behavior:'smooth',block:'nearest'});
}
function renderTableauGmi() {
    if (!tableauGmiRows.size) { resetTableauGmi(); return; }
    tableauGmiPanel.innerHTML='<h4>GMI from tableau rows</h4>'
        +'<p class="tableau-help">Combine integer-valued basic expressions with integer weights. Integral-valued basic rows can help cancel directions too: clear the fractional-row filter to inspect them.</p>'
        +'<div class="tableau-gmi-rows">'+Array.from(tableauGmiRows,([key,{result,weight}])=>{
            const b=result.basics[result.selected];
            return '<label class="tableau-gmi-row"><input type="number" step="1" class="gmi-weight" data-row="'+key+'" value="'+weight+'" aria-label="Weight for '+escapeAttr(b.name)+'"> × '
                +escapeHtml(b.kind==='activity'?'activity('+b.name+')':b.name)+' <span class="tableau-help">(LP value '+formatNum(b.value)+')</span>'
                +'<button type="button" class="btn-plot-all-lr gmi-remove" data-row="'+key+'" aria-label="Remove '+escapeAttr(b.name)+'">Remove</button></label>';
        }).join('')+'</div><div class="toolbar"><label><input id="gmi-strengthen" type="checkbox" '+(tableauGmiStrengthen?'checked':'')+'> Strengthen integer deviations (GMI)</label> '
        +'<button type="button" id="gmi-clear" class="btn-plot-all-lr">Clear rows</button></div>'
        +'<div id="gmi-result" aria-live="polite"></div>';
    tableauGmiPanel.querySelectorAll('.gmi-weight').forEach(input=>input.addEventListener('input',()=>{
        tableauGmiRows.get(Number(input.dataset.row)).weight=input.value===''?NaN:Number(input.value);
        renderTableauGmiResult();
    }));
    tableauGmiPanel.querySelectorAll('.gmi-remove').forEach(button=>button.addEventListener('click',()=>{
        tableauGmiRows.delete(Number(button.dataset.row));renderTableauGmi();
    }));
    document.getElementById('gmi-clear').onclick=resetTableauGmi;
    document.getElementById('gmi-strengthen').onchange=event=>{tableauGmiStrengthen=event.target.checked;renderTableauGmiResult();};
    renderTableauGmiResult();
}
function renderTableauGmiResult() {
    const host=document.getElementById('gmi-result');
    tableauGmiCut=null;
    try {
        const entries=Array.from(tableauGmiRows.values());
        const cut=TableauGmi.compute(entries,tableauGmiStrengthen);
        const first=entries[0].result;
        const terms=cut.terms.map(t=>({...t,var_name:modelData.variables[t.var_index].name,var_type:modelData.variables[t.var_index].var_type}));
        tableauGmiCut={...cut,terms};
        const expression=cut.basicTerms.map(t=>t.weight+' × '+t.name).join(' + ');
        host.innerHTML='<p><strong>Aggregate:</strong> '+escapeHtml(expression)+' · LP value '+formatNum(cut.beta)+' · fractional part '+formatNum(cut.fraction)+'</p>'
            +'<div class="constraint-row tableau-expression-row"><span class="constraint-name">'+(cut.strengthened?'GMI cut':'Intersection cut')+'</span>'
            +tableauConstraint({...cut,terms},first)+'</div>'
            +'<p>Violation at tableau LP: <strong>'+formatNum(cut.violation)+'</strong> · '+terms.length+' structural terms. Coefficients use RHS-one normalization in deviation space.</p>'
            +'<button type="button" id="gmi-save" class="btn-plot-all-lr">Save cut</button>'
            +'<details open><summary>Nonbasic directions and strengthening</summary><div class="tableau-scroll"><table class="tableau-table"><thead><tr><th>Deviation from bound</th><th>Weighted row directions</th><th>Aggregate direction</th><th>Integer deviation?</th><th>Intersection coefficient</th><th>Final coefficient</th></tr></thead><tbody>'
            +cut.details.map(t=>'<tr><td>'+escapeHtml(t.name)+' ('+t.orientation+' '+(t.activeBound==null?'free':formatNum(t.activeBound))+')</td><td>'+t.contributions.map(formatNum).join(' + ')+'</td><td>'+formatNum(t.direction)+(t.cancelled?' · cancelled':'')+'</td><td>'+(t.cancelled?'Cancelled':t.integerDeviation?'Yes':'No')+'</td><td>'+formatNum(t.raw)+'</td><td>'+formatNum(t.coefficient)+'</td></tr>').join('')
            +'</tbody></table></div></details><p class="tableau-help">Row activities are substituted back into model variables. A deviation is strengthened only when its expression and active bound are integer-valued. This is a numerical cut preview from the displayed LP; saving does not re-solve the model.</p>';
        document.getElementById('gmi-save').onclick=()=>{
            if (!tableauGmiCut) return;
            const id=savedIdCounter++;
            savedInequalities.set(id,{id,name:'gmi_'+(savedInequalities.size+1),terms:structuredClone(tableauGmiCut.terms),lower:tableauGmiCut.lower,upper:null,
                tableauProvenance:entries.map(({result,weight})=>({name:result.aggregate.name,weight,scope:isPresolved?'presolved displayed LP':'original displayed LP',sources:structuredClone(result.sources)}))});
            renderSavedList();showToast('GMI cut saved');
        };
    } catch (error) {
        host.textContent=error.message;
    }
}
