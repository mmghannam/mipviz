const assert = require('node:assert/strict');
const {chromium} = require('playwright');
(async()=>{
 const browser=await chromium.launch({headless:true});
 const page=await browser.newPage({viewport:{width:1280,height:1000}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 let injectStaleBulk=false, staleBulkInjected=false, freshWorkerReloads=0;
 await page.context().route('**/tableau-worker.js?*',async route=>{
     if(new URL(route.request().url()).searchParams.has('refresh'))freshWorkerReloads++;
     const response=await route.fetch();
     let body=await response.text();
     if(injectStaleBulk&&!staleBulkInjected){
         staleBulkInjected=true;
         body=body.replace('postMessage({id, result});',
             'postMessage({id, result: request.all_rows ? {aggregate: result.rows[0].aggregate, sources: result.rows[0].sources, selected: 0, basics: []} : result});');
     }
     await route.fulfill({response,body});
 });

 await page.goto(process.env.MIPVIZ_URL || 'http://127.0.0.1:8765');
 await page.locator('#file-input').setInputFiles({name:'tableau.lp',mimeType:'text/plain',buffer:Buffer.from('Maximize\n obj: x + y\nSubject To\n capacity: 2 x + 2 y <= 5\nBounds\n 0 <= x <= 10\n 0 <= y <= 10\nGenerals\n x y\nEnd\n')});
 await page.waitForFunction(()=>typeof modelData!=='undefined' && modelData && modelData.variables.length===2);
 assert.equal(await page.locator('#tableau-section').isVisible(),false);
 await page.locator('#solve-lp-btn').click();
 await page.waitForFunction(()=>lpSolution && lpSolution.is_lp);
 assert.equal(await page.locator('#tableau-section').isVisible(),true);
 await page.locator('#solve-lp-btn').click();
 assert.equal(await page.locator('#tableau-section').isVisible(),false);
 await page.locator('#solve-lp-btn').click();
 await page.waitForFunction(()=>lpSolution && lpSolution.is_lp);

 await page.locator('#tableau-section summary').click();
 await page.locator('#tableau-solve').click();
 await page.waitForSelector('#tableau-add',{state:'attached',timeout:30000});
 assert.equal(await page.locator('#tableau-add').isVisible(),false);
 await page.locator('.tableau-aggregation-detail > summary').click();
 assert.match(await page.locator('#tableau-status').innerText(),/1 fractional basic integer/);
 const directions=page.locator('.tableau-directions');
 const nonbasic=page.locator('.tableau-nonbasic');
 await nonbasic.locator(':scope > summary').click();
 assert.ok(await nonbasic.locator('th').allTextContents().then(headers=>headers.includes('Reduced cost')));
 const reducedCosts=await page.evaluate(()=>tableauSnapshot.nonbasic_variables.map(variable=>variable.reduced_cost));
 assert.ok(reducedCosts.length>0 && reducedCosts.every(Number.isFinite));
 assert.equal(await nonbasic.locator('tbody tr').count(),reducedCosts.length);
 assert.equal(await directions.getAttribute('open'),null);
 assert.equal(await directions.locator('.tableau-definitions').isVisible(),false);
 await directions.locator(':scope > summary').click();
 assert.equal(await directions.locator('.tableau-definitions').isVisible(),true);
 await directions.locator(':scope > summary').click();
 assert.equal(await directions.locator('.tableau-definitions').isVisible(),false);
 const rawRow=page.locator('.tableau-aggregation-source').first();
 await rawRow.locator(':scope > .constraint-name').click();
 assert.equal(await page.evaluate(()=>aggState.terms.size),1);
 assert.equal(await page.locator('.aggregation-panel').isVisible(),true);
 assert.match(await page.locator('#tableau-add').innerText(),/Remove/);
 await rawRow.locator(':scope > .constraint-name').click();
 assert.equal(await page.evaluate(()=>aggState.terms.size),0);
 await rawRow.focus();
 await rawRow.press('Enter');
 assert.equal(await page.evaluate(()=>aggState.terms.size),1);
 await page.locator('.aggregation-panel .agg-remove').click();
 assert.equal(await page.evaluate(()=>aggState.terms.size),0);
 assert.match(await page.locator('#tableau-add').innerText(),/Add/);

 const variable=page.locator('#tableau-detail .tableau-expression-row .var-hover').first();
 const variableIndex=await variable.getAttribute('data-var');
 await variable.hover();
 assert.ok(await page.locator('#tableau-detail .var-highlight-hover').count()>0);
 await variable.click();
 assert.equal(await page.evaluate(i=>activeVarFilter.has(i),variableIndex),true);
 await variable.click();
 assert.equal(await page.evaluate(i=>activeVarFilter.has(i),variableIndex),false);
 assert.ok(await page.locator('.tableau-source-rows .constraint-expr .var-hover').count()>0);
 const activityToggle=page.locator('.tableau-expression-row .tableau-activity').first();
 assert.equal(await activityToggle.getAttribute('open'),null);
 await activityToggle.locator('summary').click();
 assert.equal(await activityToggle.locator('.tableau-activity-expansion').isVisible(),true);
 assert.ok(await activityToggle.locator('.var-hover').count()>0);
 await activityToggle.locator('summary').click();
 assert.equal(await activityToggle.locator('.tableau-activity-expansion').isVisible(),false);
 await page.locator('.tableau-contributors > summary').click();
 const source=page.locator('.tableau-source-rows .tableau-source').first();
 await source.hover();
 assert.ok(await page.locator('#constraints-list .tableau-connected').count()>0);
 await source.click();
 assert.equal(await page.evaluate(()=>activeConstraintVarFilter),0);
 await page.evaluate(()=>clearConstraintVarFilter());

 await page.locator('#tableau-apply').click();
 assert.equal(await page.evaluate(()=>lpSolution.objective_value),2.5);
 await page.locator('#tableau-add').click();
 const first=await page.evaluate(()=>({terms:combineAggregate().terms,upper:combineAggregate().upper,n:aggState.terms.size}));
 assert.equal(first.n,1);assert.equal(first.upper,2.5);
 const constraintDetails=page.locator('#constraints-list').locator('..');
 await constraintDetails.evaluate(el=>el.open=true);
 // The tableau row can be mixed with a model row and use signed weights.
 await page.evaluate(()=>onGrab(0,'upper'));
 assert.equal(await page.evaluate(()=>aggState.terms.size),2);
 const weight=page.locator('.agg-scalar-input[data-con-idx^="tableau:"]');
 await weight.fill('-2');
 const combined=await page.evaluate(()=>({upper:combineAggregate().upper,lower:combineAggregate().lower,terms:combineAggregate().terms}));
 assert.ok(combined.terms.every(t=>Math.abs(t.coeff)<1e-9));
 assert.equal(combined.upper,0); // shared source activities cancel before their bounds are substituted
 assert.equal(combined.lower,0);
 await weight.fill('1');
 await page.locator('.agg-cg-btn').click();
 await page.locator('.agg-save-btn').click();
 assert.equal(await page.evaluate(()=>savedInequalities.size),1);
 assert.equal(await page.evaluate(()=>Array.from(savedInequalities.values())[0].tableauProvenance.length),1);
 await page.locator('#tableau-fractional').uncheck();
 assert.ok(await page.locator('#tableau-rows option').count()>=1);
 await page.locator('#tableau-section').scrollIntoViewIfNeeded();
 await page.screenshot({path:'/tmp/mipviz-tableau-ui.png',fullPage:false});
 // Resolving with a saved cut invalidates every cached tableau view.
 await page.locator('#tableau-add-all').click();
 await page.waitForFunction(()=>!tableauBusy);
 assert.ok(await page.evaluate(()=>tableauAllRows.length)>0);
 assert.notEqual(await page.evaluate(()=>tableauSnapshot),null);
 await page.locator('.saved-resolve-btn').click();
 await page.waitForFunction(()=>tableauSnapshot===null);
 assert.equal(await page.evaluate(()=>tableauCache.size),0);
 assert.equal(await page.evaluate(()=>tableauAllRows),null);
 assert.equal(await page.locator('#tableau-browser').isVisible(),false);
 assert.equal(await page.locator('#tableau-detail').innerText(),'');
 assert.equal(await page.locator('#tableau-solve').innerText(),'Explore tableau');
 assert.equal(await page.evaluate(()=>savedInequalities.size),1);
 assert.equal(await page.evaluate(()=>aggState.terms.size),2);
 const resolvedObjective=await page.evaluate(()=>lpSolution.objective_value);
 assert.ok(resolvedObjective<2.5);
 await page.locator('#tableau-fractional').check();
 await page.locator('#tableau-solve').click();
 await page.waitForFunction(()=>tableauSnapshot && !tableauBusy);
 assert.ok(Math.abs(await page.evaluate(()=>tableauSnapshot.solution.objective_value)-resolvedObjective)<1e-7);
 assert.ok(await page.evaluate(()=>tableauSnapshot.sources.some(source=>source.saved_id===0)));
 assert.match(await page.locator('#tableau-status').innerText(),/1 cuts/);
 await page.locator('.tableau-contributors > summary').click();
 await page.locator('.tableau-source-rows .tableau-source[data-saved-id="0"]').click();
 await page.evaluate(()=>clearAggregation());
 await page.locator('.tableau-aggregation-source').first().locator(':scope > .constraint-name').click();
 await page.evaluate(()=>{
     const source=tableauSnapshot.sources.find(s=>s.saved_id===0);
     onGrab('s:0','upper');
     aggState.terms.get('s:0').scale=-source.coeff*source.model_scale;
     renderAggPanel();
 });
 assert.ok(await page.evaluate(()=>combineAggregate().terms.every(t=>Math.abs(t.coeff)<1e-8)));
 assert.ok(Math.abs(await page.evaluate(()=>combineAggregate().upper))<1e-8);
 // Model-space changes must clear both tableau data and aggregations.
 await page.evaluate(()=>resetPlaygroundState());
 assert.equal(await page.evaluate(()=>tableauSnapshot),null);
 assert.equal(await page.evaluate(()=>aggState.terms.size),0);
 assert.equal(await page.locator('#tableau-browser').isVisible(),false);
 // Fractional tableau rows often mix signs and have no finite activity bound
 // until combined with another row. They must still be addable.
 await page.locator('#file-input').setInputFiles({name:'mixed-tableau.lp',mimeType:'text/plain',buffer:Buffer.from('Maximize\n obj: 2 x + y\nSubject To\n sum: x + y <= 3.5\n difference: x - y <= 0.5\nBounds\n 0 <= x <= 10\n 0 <= y <= 10\nGenerals\n x y\nEnd\n')});
 await page.waitForFunction(()=>modelData && modelData.constraints.length===2);
 assert.equal(await page.locator('#tableau-section').isVisible(),false);
 await page.locator('#solve-lp-btn').click();
 await page.waitForFunction(()=>lpSolution && lpSolution.is_lp);
 await page.locator('#tableau-fractional').check();
 await page.locator('#tableau-solve').click();
 await page.waitForSelector('#tableau-add',{state:'attached'});
 await page.locator('.tableau-aggregation-detail > summary').click();
 assert.equal(await page.evaluate(()=>tableauSnapshot.aggregate.lower),null);
 assert.equal(await page.evaluate(()=>tableauSnapshot.aggregate.upper),null);
 assert.equal(await page.locator('#tableau-add').isEnabled(),true);
 await page.locator('#tableau-add').click();
 assert.equal(await page.evaluate(()=>aggState.terms.size),1);
 assert.equal(await page.locator('.aggregation-panel').isVisible(),true);
 await page.evaluate(()=>{
     const source=tableauSnapshot.sources.find(s=>s.coeff*s.model_scale<0);
     onGrab(source.index,'upper');
     aggState.terms.get(String(source.index)).scale=-source.coeff*source.model_scale;
     renderAggPanel();
 });
 assert.equal(await page.evaluate(()=>Number.isFinite(combineAggregate().upper)),true);
 await page.evaluate(()=>{
     const key='tableau:'+tableauEpoch+':'+tableauSnapshot.selected;
     aggState.terms.get(key).scale=2;
     renderAggPanel();
 });
 // Simulate an already-loaded solver that ignores the new bulk request.
 injectStaleBulk=true;
 await page.evaluate(()=>{if(tableauWorker)tableauWorker.terminate();tableauWorker=null;});
 await page.locator('#tableau-add-all').click();
 await page.waitForFunction(()=>!tableauBusy);
 assert.equal(await page.evaluate(()=>Array.from(aggState.terms.keys()).filter(k=>k.startsWith('tableau:')).length),1);
 assert.equal(staleBulkInjected,true);
 assert.equal(freshWorkerReloads,1);
 assert.equal(await page.evaluate(()=>Array.from(aggState.terms.keys()).filter(k=>k.startsWith('tableau:')).every(k=>tableauSnapshot.basics.find(b=>b.row===Number(k.split(':').pop())).fractional)),true);
 assert.ok(!(await page.locator('#tableau-status').innerText()).includes('not iterable'));
 assert.equal(await page.evaluate(()=>aggState.terms.get('tableau:'+tableauEpoch+':'+tableauSnapshot.selected).scale),2);
 assert.equal(await page.evaluate(()=>Array.from(aggState.terms.keys()).filter(k=>!k.startsWith('tableau:')).length),1);
 await page.locator('#tableau-add-all').click();
 await page.waitForFunction(()=>!tableauBusy);
 assert.equal(await page.evaluate(()=>aggState.terms.size),2);

 // Both fractional basic integer rows must be added by one click.
 await page.locator('#file-input').setInputFiles({name:'two-fractional.lp',mimeType:'text/plain',buffer:Buffer.from('Maximize\n obj: x + y\nSubject To\n a: 2 x + y <= 4\n b: x + 2 y <= 4\nBounds\n 0 <= x <= 10\n 0 <= y <= 10\nGenerals\n x y\nEnd\n')});
 await page.waitForFunction(()=>modelData && modelData.name.includes('two-fractional'));
 await page.locator('#solve-lp-btn').click();
 await page.waitForFunction(()=>lpSolution && lpSolution.is_lp);
 await page.locator('#tableau-add-all').click();
 await page.waitForFunction(()=>!tableauBusy);
 assert.equal(await page.evaluate(()=>aggState.terms.size),2);
 assert.match(await page.locator('#tableau-status').innerText(),/2 fractional tableau rows added/);
 // A second model exercises basic activities and on-demand row extraction.
 await page.locator('#file-input').setInputFiles({name:'basis.lp',mimeType:'text/plain',buffer:Buffer.from('Maximize\n obj: x + y\nSubject To\n a: x + 2 y <= 6\n b: 2 x + y <= 6\n c: x - y <= 1\nBounds\n 0 <= x <= 10\n 0 <= y <= 10\nGenerals\n x y\nEnd\n')});
 await page.waitForFunction(()=>modelData && modelData.constraints.length===3);
 assert.equal(await page.locator('#tableau-section').isVisible(),false);
 await page.locator('#solve-lp-btn').click();
 await page.waitForFunction(()=>lpSolution && lpSolution.is_lp);
 // With an integral basis, bulk addition adds no rows, even before exploring one.
 await page.locator('#tableau-add-all').click();
 await page.waitForFunction(()=>!tableauBusy);
 assert.equal(await page.evaluate(()=>aggState.terms.size),0);
 assert.equal(await page.evaluate(()=>tableauSnapshot),null);
 await page.evaluate(()=>clearAggregation());

 await page.locator('#tableau-solve').click();
 await page.waitForFunction(()=>tableauSnapshot && !tableauBusy);
 await page.locator('#tableau-fractional').uncheck();
 const activity=await page.evaluate(()=>tableauSnapshot.basics.find(b=>b.kind==='activity').row);
 await page.locator('#tableau-rows').selectOption(String(activity));
 await page.waitForFunction(row=>tableauCache.has(row)&&!tableauBusy,activity);
 assert.match(await page.locator('#tableau-detail h4').first().innerText(),/Basic activity/);
 await page.setViewportSize({width:390,height:844});
 await page.locator('#tableau-section').scrollIntoViewIfNeeded();
 await page.screenshot({path:'/tmp/mipviz-tableau-mobile.png'});
 assert.equal(await page.locator('#tableau-section').evaluate(el=>el.scrollWidth>el.clientWidth),false);
 await page.evaluate(()=>{tableauSolve.click();tableauSolve.click();});
 assert.equal(await page.evaluate(()=>tableauBusy),false);
 assert.equal(await page.evaluate(()=>tableauWorker),null);
 assert.equal(await page.locator('#tableau-fractional').isEnabled(),true);
 assert.deepEqual(errors,[]);
 await browser.close();
 console.log('Tableau UI: shared variable rendering, hover/filter links, connected source constraints, worker solve, signed aggregation, rounding, saved provenance, row selection, mobile and cancellation passed');
})().catch(e=>{console.error(e);process.exit(1);});
