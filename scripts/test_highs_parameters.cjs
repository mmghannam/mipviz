const assert = require('node:assert/strict');
const fs = require('node:fs');
const {chromium} = require('playwright');

(async () => {
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.route('https://**', route => route.abort());
        page.setDefaultTimeout(7000);
        const url = new URL(process.env.MIPVIZ_URL || 'http://127.0.0.1:8765/');
        url.hash = 'parameters=highs';
        await page.goto(url.href);
        const dialog = page.locator('#solver-params');
        const field = name => dialog.getByLabel(name, {exact:true});
        const category = name => page.locator('#sp-nav [data-key="' + name + '"]').click();
        const gear = page.locator('#solver-settings-btn');
        const saved = () => page.evaluate(() => loadSolverParams('highs'));
        await field('time_limit').waitFor();
        assert.equal(await page.textContent('#sp-title'), 'HiGHS parameters');
        assert.equal(await field('time_limit').inputValue(), 'inf');
        assert.equal(await page.locator('#sp-quick-solver option[value=hipo]').count(), 0);
        await page.evaluate(() => saveSolverParams('scip', 'emphasis: feasibility'));
        await page.click('#sp-text');
        await page.fill('#sp-source', 'threads = 2');
        await page.click('#sp-save');
        assert.match(await page.textContent('#sp-status'), /threads.*range/);
        assert.equal(await saved(), '');
        assert.match(await page.evaluate(() => {
            try { API.solverParameters('highs', 'threads = 2'); }
            catch (err) { return err.message; }
        }), /threads/);
        const seed = '# trial\npresolve off\nrandom_seed = 17 # keep\ntime_limit = inf\noutput_flag = false';
        await page.locator('#sp-file').setInputFiles({name:'trial.options', mimeType:'text/plain', buffer:Buffer.from(seed)});
        await page.waitForFunction(() => document.getElementById('sp-source').value.includes('random_seed'));
        await page.click('#sp-explore');
        assert.equal(await page.inputValue('#sp-quick-presolve'), 'off');
        assert.equal(await field('output_flag').inputValue(), 'false');
        await page.selectOption('#sp-quick-solver', 'simplex');
        await category('limits');
        await page.click('[title="time_limit = 60"]');
        await page.click('[title="mip_rel_gap = 0.01"]');
        await field('mip_max_nodes').fill('-1');
        assert.equal(await field('mip_max_nodes').getAttribute('aria-invalid'), 'true');
        await page.click('#sp-save');
        assert.match(await page.textContent('#sp-status'), /range/);
        assert.equal(await saved(), '');
        await page.fill('#sp-source', (await page.inputValue('#sp-source')).replace('nodes = -1','nodes = 1000'));
        await page.click('#sp-explore');
        await category('All parameters');
        await page.fill('#sp-search', 'feasibility tolerance');
        await field('mip_feasibility_tolerance').fill('1e-6');
        await page.click('#sp-changes');
        await field('presolve').selectOption('on');
        assert.equal(await page.inputValue('#sp-quick-presolve'), 'on');
        await page.selectOption('#sp-quick-presolve', 'off');
        await page.click('#sp-text');
        const text = await page.inputValue('#sp-source');
        for (const assignment of ['random_seed = 17 # keep', 'time_limit = 60', 'mip_rel_gap = 0.01',
            'solver = simplex', 'mip_max_nodes = 1000', 'presolve = off']) assert.ok(text.includes(assignment), text);
        const pending = page.waitForEvent('download');
        await page.click('#sp-export');
        const file = await pending;
        assert.equal(file.suggestedFilename(), 'mipviz.options');
        assert.equal(fs.readFileSync(await file.path(), 'utf8').trim(), text);
        await page.click('#sp-save');
        assert.equal(await saved(), text, await page.textContent('#sp-status'));
        await page.locator('#file-input').setInputFiles({name:'opts.lp', mimeType:'text/plain',
            buffer:Buffer.from('Maximize\n obj: x + y\nSubject To\n cap: 2 x + 2 y <= 5\nGenerals\n x y\nEnd\n')});
        await gear.click();
        assert.equal(await page.inputValue('#sp-global'), 'feasibility');
        await page.keyboard.press('Escape');
        await page.click('[data-solver="highs"]');
        await page.click('#solve-lp-btn');
        await page.waitForFunction(() => lpSolution && lpSolution.is_lp);
        assert.equal(await page.evaluate(() => lpSolution.objective_value), 2.5);
        await page.click('#solve-lp-btn');
        async function solve() {
            await page.click('#solve-mip-btn');
            await page.waitForFunction(() => document.getElementById('solve-modal-title').textContent.startsWith('Solve '));
            assert.equal(await page.textContent('#solve-modal-title'), 'Solve Complete', await page.textContent('#solve-log'));
            await page.click('#solve-modal-close');
            return page.evaluate(() => [mipSolution.status, mipSolution.objective_value]);
        }
        assert.deepEqual(await solve(), ['Optimal', 2]);
        await page.setViewportSize({width:390,height:810});
        await gear.click();
        assert.equal(await page.inputValue('#sp-quick-solver'), 'simplex');
        assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
        await field('time_limit').fill('0');
        await page.click('#sp-save');
        assert.equal((await solve())[0], 'TimeLimit');
        await gear.click();
        await page.click('#sp-clear');
        await page.click('#sp-save');
        assert.equal(await saved(), '');
        assert.equal(await page.evaluate(() => loadSolverParams('scip')), 'emphasis: feasibility');
        assert.deepEqual(errors, []);
        console.log('HiGHS explorer, options round trip, validation, solver isolation, LP, MIP and time limit passed');
    } finally { await browser.close(); }
})().catch(err => {console.error(err); process.exitCode = 1;});
