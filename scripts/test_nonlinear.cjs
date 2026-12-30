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
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        page.setDefaultTimeout(8000);
        await page.goto(url);
        // min x + y, x^2 + y >= 4, x in [0,3], y binary.
        const nl = `g3 2 1 0
 2 1 1 0 0
 1 0
 0 0
 1 0 0
 0 0 0 1
 1 0 0 0 0
 2 2
 0 0
 0 0 0 0 0
C0
o5
v0
n2
O0 0
n0
r
2 4
b
0 0 3
0 0 1
k1
1
J0 2
0 0
1 1
G0 2
0 1
1 1
`;
        const { gzipSync } = require('node:zlib');
        // With y binary, xy >= 1 forces y = 1 and x >= 1. The minimum is 2.
        const quadratic = `Minimize
 obj: y + [ 2 x^2 ] / 2
Subject To
 product: [ x * y ] >= 1
 cap: x + y <= 4
Bounds
 0 <= x <= 3
Binary
 y
End
`;
        const square = quadratic.replace('y + [ 2 x^2 ] / 2', 'x + y')
            .replace('[ x * y ] >= 1', 'y + [ x^2 ] >= 4');
        // Move the square into the NL objective, keeping a linear constraint.
        const nlObjective = nl.replace(' 1 0\n 0 0\n 1 0 0', ' 0 1\n 0 0\n 0 1 0')
            .replace('C0\no5\nv0\nn2\nO0 0\nn0', 'C0\nn0\nO0 0\no5\nv0\nn2')
            .replace('2 4', '2 2').replace('J0 2\n0 0', 'J0 2\n0 1').replace('G0 2\n0 1', 'G0 2\n0 0');
        const examples = [
            {name: 'square.nl.gz', buffer: gzipSync(nl), square: true},
            {name: 'square.lp', buffer: Buffer.from(square), square: true},
            {name: 'product.lp.gz', buffer: gzipSync(quadratic), quadratic: true},
            {name: 'max.lp', buffer: Buffer.from(quadratic.replace('Minimize', 'Maximize').replace('/ 2', '/ 2 + 3')), quadratic: true, max: true},
            {name: 'objective.nl', buffer: Buffer.from(nlObjective), nlObjective: true},
            {name: 'objective.lp', buffer: Buffer.from(quadratic.replace(' [ x * y ] >= 1\n cap: x + y <= 4', ' x + y >= 2')), lpObjective: true},
        ];
        for (const file of process.argv.slice(2)) examples.push({name: path.basename(file), buffer: fs.readFileSync(file)});
        for (const example of examples) {
            await page.reload();
            await page.evaluate(() => { currentSolver = 'highs'; });
            await page.locator('#file-input').setInputFiles({name: example.name, buffer: example.buffer, mimeType: 'application/octet-stream'});
            await page.locator('.constraint-row').first().waitFor({state: 'attached'});
            assert.equal(await page.evaluate(() => currentSolver), 'scip');
            assert.equal(await page.locator('#presolve-btn, #solve-lp-btn, [data-solver="highs"]').evaluateAll(els => els.some(e => e.offsetWidth)), false);
            const nonlinear = page.locator('.type-tag[data-type="nonlinear"]');
            assert.equal(await page.locator('.constraint-name').filter({hasText: /^(quadobj|objcons)$/}).count(), 0);
            if (await nonlinear.count()) {
                await nonlinear.click();
            } else {
                await page.locator('summary').filter({hasText: /^Constraints/}).click();
            }
            const rows = page.locator('.constraint-row:visible');
            const count = await rows.count();
            assert.ok(count > 0);
            const first = rows.first();
            console.log(example.name, count, (await first.innerText()).slice(0, 130));
            if (example.quadratic) {
                assert.equal(count, 1);
                assert.match(await first.innerText(), /x[01] · x[01]/);
            }
            if (example.nlObjective || example.lpObjective) {
                assert.equal(await nonlinear.count(), 0);
                assert.equal(count, 1);
            }
            if (example.quadratic || example.nlObjective || example.lpObjective) {
                assert.deepEqual(await page.evaluate(() => [
                    modelData.constraints.length, modelData.stats.num_constraints, modelData.stats.num_nonzeros
                ]), example.quadratic ? [2, 2, 4] : [1, 1, 2]);
                const objective = page.locator('#objective');
                assert.ok(await objective.isVisible());
                assert.equal(await objective.locator('sup').textContent(), '2');
                assert.equal(await objective.locator('.var-hover').count(), 2);
                if (example.max) assert.match(await objective.innerText(), /^max 3 \+/);
                const aux = await page.evaluate(() => modelData._objectiveLink.aux);
                assert.equal(await objective.locator('[data-var="' + aux + '"]').count(), 0);
                assert.match(await objective.innerText(), example.max ? /^max / : /^min /);
                await page.locator('#objective-formulation summary').click();
                assert.match(await page.locator('#objective-explanation').innerText(),
                    (example.quadratic || example.lpObjective) ? /quadobjvar.*quadobj/ : /nlobjvar.*objcons/);
                assert.match(await page.locator('#objective-row').innerText(), example.max ? /≥/ : /≤/);
                assert.equal(await page.locator('#solver-objective [data-var="' + aux + '"]').count(), 1);
                // An auxiliary-looking name alone must never trigger substitution.
                assert.equal(await page.evaluate(() => {
                    const model = structuredClone(modelData);
                    model.constraints.push(model._objectiveLink.row);
                    model.variables[model._objectiveLink.aux].lower = 0;
                    return recoverObjective(model, currentUploadFile.name);
                }), null);
            }
            if (example.square) {
                assert.ok(await page.locator('#objective-formulation').isHidden());
                assert.equal(count, 1);
                assert.equal(await first.locator('sup').textContent(), '2');
                assert.equal(await first.locator('.var-hover').count(), 2);
                assert.match(await page.evaluate(() => formatConstraintLatex(modelData.constraints[0]).lhs), /\^\{2\}/);
            }
            await page.locator('#math-toggle').click();
            assert.ok(await first.locator('.constraint-lhs').textContent());
            await page.locator('#math-toggle').click();
            await first.locator('.constraint-filter-btn').click();
            assert.equal(await page.evaluate(() => filteredVarIndices.length), await first.locator('.var-hover').evaluateAll(els => new Set(els.map(e => e.dataset.var)).size));
            await page.locator('#solve-mip-btn').click();
            await page.locator('#solve-modal-apply').click();
            const result = await page.evaluate(() => [lpSolution.status, lpSolution.objective_value, lpSolution.col_values.length]);
            console.log(result);
            if (example.square || example.quadratic || example.nlObjective || example.lpObjective) {
                assert.equal(result[0], 'Optimal');
                assert.ok(Math.abs(result[1] - (example.max ? 13 : 2)) < 1e-5);
            }
            assert.equal(await page.locator('#root-cuts-btn').isVisible(), false);
            assert.deepEqual(errors, []);
        }
    } finally {
        await browser.close();
        server.close();
    }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
