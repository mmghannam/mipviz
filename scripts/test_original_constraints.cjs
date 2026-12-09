const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../static');
const server = http.createServer((req, res) => {
    const file = path.resolve(root, '.' + new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '/index.html'));
    if (!file.startsWith(root + path.sep)) {res.writeHead(403).end(); return;}
    fs.readFile(file, (err, data) => {
        if (err) {res.writeHead(404).end(); return;}
        const type = {'.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.html': 'text/html'}[path.extname(file)];
        res.setHeader('Content-Type', type || 'application/octet-stream');
        res.end(data);
    });
});
(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({headless: true});
    try {
        const page = await browser.newPage();
        await page.route(/https:\/\//, route => route.abort());
        const url = `http://127.0.0.1:${server.address().port}/`;
        await page.goto(url);
        await page.evaluate(() => {
            originalModelData = {constraints: [
                {name: 'source', lower: 2, upper: 7, terms: [
                    {var_index: 99, var_name: '<original_x>', var_type: 'integer', coeff: 3}
                ]}
            ]};
            modelData = {constraints: [], variables: [] , original_constraint_names: ['source', null]};
            isPresolved = true;
            const c = {name: 'reduced', lower: null, upper: 4, terms: []};
            const host = document.querySelector('#constraints-list');
            host.innerHTML = '';
            host.appendChild(createConstraintRow(c, 0));
            host.appendChild(createConstraintRow(c, 1));
        });
        await page.evaluate(() => document.querySelector('#results-section').classList.remove('hidden'));
        const buttons = page.locator('button.constraint-tags-toggle').filter({hasText: /^diff$/});
        assert.equal(await buttons.count(), 2);
        assert.equal(await buttons.nth(1).isDisabled(), true);
        // The results section is normally revealed by file loading.
        await page.evaluate(() => document.querySelector('#results-section').classList.remove('hidden'));
        await buttons.first().evaluate(button => button.click());
        const detail = page.locator('.constraint-original-detail');
        assert.match(await detail.textContent(), /Original → Presolved/);
        assert.match(await detail.locator('.presolve-diff-line').first().textContent(), /2 ≤ 3 <original_x> ≤ 7/);
        assert.match(await detail.locator('.presolve-diff-line').nth(1).textContent(), /0 ≤ 4/);
        assert.ok(await detail.locator('.presolve-diff-line del').count() > 0);
        assert.ok(await detail.locator('.presolve-diff-line ins').count() > 0);
        assert.equal(await detail.locator('original_x').count(), 0);
        assert.equal(await buttons.first().getAttribute('aria-expanded'), 'true');
        await buttons.first().evaluate(button => button.click());
        assert.equal(await detail.getAttribute('hidden'), '');
        console.log('Original form expands safely using original names and bounds; unavailable links are disabled');
        await page.evaluate(() => {
            originalModelData = {variables: [
                {name: '<original_v>', lower: null, upper: 12, obj: -3, var_type: 'integer'},
                {name: 'duplicate', lower: 0, upper: 1, obj: 0, var_type: 'binary'},
                {name: 'duplicate', lower: 0, upper: 2, obj: 1, var_type: 'integer'}
            ]};
            modelData = {variables: ['renamed', 'duplicate', '<original_v>'].map(name => ({name, lower: 0, upper: 8, var_type: 'binary', obj: -2})),
                original_variable_names: ['<original_v>', null, null]};
            const host = document.querySelector('#variables-list');
            host.innerHTML = '';
            for (let i = 0; i < 3; i++) {
                const row = document.createElement('div');
                row.className = 'variable-row';
                row.innerHTML = '<span class="variable-label-area"></span>';
                appendOriginalVariable(row, i);
                host.appendChild(row);
            }
        });
        const varButtons = page.locator('.variable-original-toggle');
        assert.equal(await varButtons.count(), 3);
        assert.equal(await varButtons.nth(1).isDisabled(), true);
        assert.equal(await varButtons.nth(2).textContent(), 'diff (same name)');
        await varButtons.first().evaluate(button => button.click());
        const variableDiff = page.locator('#variable-original-0');
        assert.match(await variableDiff.textContent(), /Objective coefficient/);
        assert.equal(await variableDiff.locator('tbody del').count(), 5);
        assert.equal(await variableDiff.locator('tbody ins').count(), 5);
        assert.match(await variableDiff.textContent(), /−∞/);
        assert.equal(await page.locator('#variable-original-0 original_v').count(), 0);
        await varButtons.first().evaluate(button => button.click());
        assert.equal(await page.locator('#variable-original-0').getAttribute('hidden'), '');
        console.log('Original variables show original metadata, label name matches, and reject duplicate names');
        const semanticDiff = await page.evaluate(() => {
            modelData.original_variable_names = ['a', 'b', 'c'];
            const term = (var_name, var_index, coeff) => ({var_name, var_index, coeff});
            return constraintDiffHtml(
                {lower: null, upper: 5, terms: [term('a', 8, 2), term('b', 9, 3)]},
                {lower: null, upper: 4, terms: [term('t_b', 1, 3), term('t_a', 0, 4), term('t_c', 2, 1)]}, true);
        });
        assert.match(semanticDiff, /<del>2 a<\/del>/);
        assert.match(semanticDiff, /<ins>\+ 4 a<\/ins>/);
        assert.match(semanticDiff, /<ins>\+ c<\/ins>/);
        assert.doesNotMatch(semanticDiff, /<(?:del|ins)>[^<]*3 b/);
        assert.match(semanticDiff, /<del>≤ 5<\/del>/);
        assert.match(semanticDiff, /<ins>≤ 4<\/ins>/);
        console.log('Semantic diff aligns renamed/reordered terms and highlights coefficient and bound changes');
        if (process.env.DIFF_SCREENSHOT) {
            await page.evaluate(html => {
                const variable = document.querySelector('#variable-original-0').innerHTML;
                document.body.innerHTML = '<main style="padding:32px;max-width:1000px">' +
                    '<div class="constraint-original-detail">' + html + '</div>' +
                    '<div class="variable-original-detail" style="margin-top:24px">' + variable + '</div></main>';
            }, semanticDiff);
            await page.screenshot({path: process.env.DIFF_SCREENSHOT});
        }



    } finally {
        await browser.close();
    }
})().catch(err => {console.error(err); process.exitCode = 1;}).finally(() => server.close());
