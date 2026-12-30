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
        // Reopen the exact bytes downloaded from Chromium in a fresh SCIP instance.
        const wasm = await require('../static/mipviz_wasm.js')();
        function solveDownload(bytes) {
            const filename = '/tmp/download.cip';
            wasm.FS.writeFile(filename, bytes);
            const status = wasm.ccall('mipviz_solve_mip_scip', 'number',
                ['string', 'number', 'string', 'number'], [filename, filename.length, '', 0]);
            const result = JSON.parse(wasm.UTF8ToString(wasm._mipviz_result_ptr(), wasm._mipviz_result_len()));
            wasm._mipviz_free_result();
            assert.equal(status, 0, result.error);
            return result;
        }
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
        const disk = `Maximize
 obj: x + y + 2 w + 3
Subject To
 disk: [ x^2 + y^2 ] + w <= 3
Bounds
 0 <= x <= 5
 0 <= y <= 5
 w = 1
End
`;
        // Ten binary products become SCIP AND constraints during presolve.
        const binaryProducts = `Minimize
 obj: [ 2 z1^2 + 2 z2^2 + 2 z3^2 + 2 z4^2 ] / 2
Subject To
 c1: z1 + 2 x0 + 2 x1 + 2 x1 + 2 x2 + 2 x2 + 2 x3 + 2 x3 + 2 x4 + [ -4 x0 * x1 -4 x1 * x2 -4 x2 * x3 -4 x3 * x4 ] = 4
 c2: z2 + 2 x0 + 2 x2 + 2 x1 + 2 x3 + 2 x2 + 2 x4 + [ -4 x0 * x2 -4 x1 * x3 -4 x2 * x4 ] = 3
 c3: z3 + 2 x0 + 2 x3 + 2 x1 + 2 x4 + [ -4 x0 * x3 -4 x1 * x4 ] = 2
 c4: z4 + 2 x0 + 2 x4 + [ -4 x0 * x4 ] = 1
Bounds
 -4 <= z1 <= 4
 -3 <= z2 <= 3
 -2 <= z3 <= 2
 -1 <= z4 <= 1
Binary
 x0 x1 x2 x3 x4
Generals
 z1 z2 z3 z4
End
`;
        const examples = [
            {name: 'binary-products.lp', buffer: Buffer.from(binaryProducts), products: true},
            {name: 'disk.lp', buffer: Buffer.from(disk), disk: true},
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
            assert.equal(await page.locator('#solve-lp-btn, [data-solver="highs"]').evaluateAll(els => els.some(e => e.offsetWidth)), false);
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
                await page.locator('#q-matrix').click();
                assert.ok(await objective.isHidden());
                assert.equal(await page.locator('#q-value').textContent(), '1');
                assert.equal(await page.locator('#q-offset').textContent(), example.max ? '3' : '0');
                await page.locator('#q-expression').click();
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
                assert.ok(await page.locator('#q-toolbar').isHidden());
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
            const presolve = page.locator('#presolve-btn');
            const download = page.locator('#download-presolved-btn');
            await presolve.click();
            await download.waitFor({state: 'visible'});
            assert.equal(await presolve.textContent(), 'Original');
            assert.ok(await page.locator('#solve-lp-btn').isHidden());
            assert.equal(await page.locator('.constraint-name').filter({hasText: /^(quadobj|objcons)$/}).count(), 0);
            const view = await page.evaluate(() => ({
                stats: modelData.stats, presolve: modelData.presolve,
                nonlinear: modelData.constraints.filter(c => c.expression).length,
                objective: !!modelData._objectiveLink?.row.expression,
                offset: modelData.obj_offset,
                rows: modelData.original_constraint_names.length,
            }));
            assert.equal(view.rows, view.stats.num_constraints);
            assert.equal(view.presolve.format, 'cip');
            const pending = page.waitForEvent('download');
            await download.click();
            const file = await pending;
            assert.match(file.suggestedFilename(), /-presolved\.cip$/);
            const bytes = fs.readFileSync(await file.path());
            const cip = bytes.toString();
            assert.match(cip, /\nEND\s*$/);
            assert.equal((cip.match(/\[nonlinear\]/g) || []).length, view.nonlinear + Number(view.objective));
            if (example.products) {
                assert.equal(view.stats.num_constraints, 14);
                assert.equal((cip.match(/\[and\]/g) || []).length, 10);
                await page.locator('.type-tag[data-type="and"]').click();
                assert.equal(await rows.count(), 10);
                assert.match(await first.innerText(), /x\d+ = x\d+ ∧ x\d+/);
                assert.deepEqual(await page.evaluate(() => {
                    const terms = ['z', 'x[1,2]', 'y'].map((var_name, var_index) =>
                        ({var_name, var_index, var_type: 'binary'}));
                    const row = (handler, text) => formatNativeRow({terms, native: {handler, text}}, true);
                    const native = {handler: 'or', text: '<z>[B] == or(<x[1,2]>[B],<~y>[B])'};
                    const probe = document.body.appendChild(document.createElement('div'));
                    const checks = [false, true].map(compare => {
                        probe.innerHTML = formatNativeRow({terms, native}, compare);
                        const bar = probe.querySelector('.negated-literal');
                        return [probe.textContent, bar.textContent, getComputedStyle(bar).textDecorationLine,
                            bar.querySelector('.var-hover')?.dataset.var ?? null];
                    });
                    probe.remove();
                    return [
                        ...checks,
                        row('logicor', 'logicor(<x[1,2]>,<y>)'),
                        row('and', '<z> == and()'),
                    ];
                }), [['x0 = x1 ∨ x2', 'x2', 'overline', '2'], ['z = x[1,2] ∨ y', 'y', 'overline', null],
                    'x[1,2] ∨ y = 1', 'z = 1']);
                assert.equal(await first.locator('.var-hover').count(), 3);
                await first.locator('.constraint-filter-btn').click();
                assert.equal(await page.evaluate(() => filteredVarIndices.length), 3);
            }
            if (example.disk) {
                assert.equal(view.nonlinear, 1);
                assert.equal(view.offset, 5);
                assert.deepEqual(view.presolve.eliminated, [[2, 1]]);
                assert.ok(await page.evaluate(() => modelData.variables.every(v => v.upper < 1.42 && v.obj === 1)));
                await page.locator('#nonlinear-presolve summary').click();
                await page.locator('#nonlinear-presolve .constraint-expr').waitFor();
                assert.match(await page.locator('#nonlinear-presolve').innerText(), /w\) = 1/);
                if (await page.locator('#vars-compress-btn').isHidden()) {
                    await page.locator('summary').filter({hasText: /^Variables/}).click();
                }
                if (await page.locator('#vars-compress-btn').evaluate(b => b.classList.contains('active'))) {
                    await page.locator('#vars-compress-btn').click();
                }
                await page.locator('.variable-original-toggle').first().click();
                assert.match(await page.locator('.variable-original-detail:visible').innerText(), /Upper bound.*5.*1\.414/);
                const row = page.locator('.constraint-row').filter({hasText: 'disk'}).first();
                await row.getByRole('button', {name:'diff', exact:true}).click();
                const diff = row.locator('.presolve-diff-line');
                assert.equal(await diff.count(), 2);
                assert.equal(await diff.locator('sup').count(), 4);
                assert.match(await diff.first().innerText(), /w/);
                assert.doesNotMatch(await diff.last().innerText(), /w/);
            }
            if (example.max) assert.equal(view.presolve.optimum, 13);
            if (example.name === 'ex1224.nl') {
                assert.equal(view.objective, true);
                assert.equal(view.nonlinear, 3);
            }
            if (!example.disk) {
                await presolve.click();
                await download.waitFor({state:'hidden'});
                assert.equal(await presolve.textContent(), 'Presolve');
            }
            await page.locator('#solve-mip-btn').click();
            await page.locator('#solve-modal-apply').click();
            const result = await page.evaluate(() => [lpSolution.status, lpSolution.objective_value, lpSolution.col_values.length]);
            console.log(result);
            const reopened = solveDownload(bytes);
            assert.equal(reopened.status, 'Optimal');
            assert.ok(Math.abs(reopened.objective_value - result[1]) < 1e-5,
                'CIP objective differs from original for ' + example.name);
            assert.equal(await page.evaluate(() => isPresolved), false);
            if (example.disk) assert.ok(Math.abs(result[1] - 7) < 1e-5);
            if (example.square || example.quadratic || example.nlObjective || example.lpObjective) {
                assert.equal(result[0], 'Optimal');
                assert.ok(Math.abs(result[1] - (example.max ? 13 : 2)) < 1e-5);
            }
            assert.equal(await page.locator('#root-cuts-btn').isVisible(), false);
            assert.deepEqual(errors, []);
        }
        // A single off-diagonal entry represents two symmetric contributions.
        // At x1=x2=1 the minimum is 10 - 1 - 2*3 + 2 = 5.
        const qs = '# ObjectiveOffset 10\n3 3\n1 1 -1\n1 2 -3\n2 2 2\n';
        for (const name of ['sample.qs', 'sample.qs.gz']) {
            await page.reload();
            await page.locator('#file-input').setInputFiles({
                name, mimeType: 'application/octet-stream',
                buffer: name.endsWith('.gz') ? gzipSync(qs) : Buffer.from(qs),
            });
            await page.locator('#objective .var-hover').first().waitFor();
            assert.equal(await page.evaluate(() => modelData.stats.num_binary), 3);
            assert.equal(await page.evaluate(() => modelData.stats.num_constraints), 0);
            assert.equal(await page.locator('#download-btn').getAttribute('download'), name);
            assert.match(await page.locator('#objective').innerText(), /10.*6/);
            await page.locator('#q-matrix').click();
            assert.match(await page.locator('#q-dim').textContent(), /3 × 3 .*4 nonzeros/);
            const canvas = page.locator('#q-canvas');
            await canvas.scrollIntoViewIfNeeded();
            const {width} = await canvas.boundingBox();
            const center = 48 + (width - 52) / 6;
            await canvas.click({position: {x: center, y: center}});
            assert.equal(await page.locator('#q-value').textContent(), '-1');
            await canvas.press('ArrowRight');
            assert.equal(await page.locator('#q-value').textContent(), '-3');
            assert.match(await page.locator('#q-term').textContent(), /^-6 · x0 · x1$/);
            await canvas.press('ArrowDown');
            assert.equal(await page.locator('#q-value').textContent(), '2');
            await page.locator('#q-zoom-in').click();
            assert.equal(await page.locator('#q-value').textContent(), '2');
            await page.locator('#q-reset').click();
            await page.locator('#solve-mip-btn').click();
            await page.locator('#solve-modal-apply').click();
            assert.ok(Math.abs(await page.evaluate(() => lpSolution.objective_value) - 5) < 1e-6);
            await page.locator('#presolve-btn').click();
            await page.locator('#download-presolved-btn').waitFor();
            await page.locator('#q-toolbar').waitFor({state: 'hidden'});
            assert.equal(await page.locator('.constraint-name').filter({hasText: /^quadobj$/}).count(), 0);
        }
        await page.reload();
        await page.locator('#file-input').setInputFiles({name: 'invalid.qs', mimeType:'text/plain',
            buffer: Buffer.from('2 2\n1 1 4\n')});
        await page.locator('.upload-status.error').filter({hasText: /expected 2 entries/}).waitFor();
        await page.reload();
        await page.locator('#file-input').setInputFiles({
            name: 'impossible.lp', mimeType: 'text/plain',
            buffer: Buffer.from(disk.replace('<= 3', '<= -1')),
        });
        await page.locator('#presolve-btn').click();
        await page.locator('.toast').filter({hasText: /infeasible/}).waitFor();
        assert.ok(await page.locator('#download-presolved-btn').isHidden());
        assert.equal(await page.evaluate(() => isPresolved), false);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
        server.close();
    }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
