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
        const lp = 'Minimize\n obj: 3 x\nSubject To\n c: x >= 2\nBounds\n x <= 2\nEnd\n';
        await page.locator('#file-input').setInputFiles({name: 'download-test.lp', mimeType:'text/plain', buffer:Buffer.from(lp)});
        await page.waitForFunction(() => !document.querySelector('#results-section').classList.contains('hidden'));
        for (const solver of ['scip', 'highs']) {
            await page.evaluate(async solver => {currentSolver = solver; await doPresolve();}, solver);
            const button = page.locator('#download-presolved-btn');
            await button.waitFor({state:'visible'});
            const pending = page.waitForEvent('download');
            await button.click();
            const download = await pending;
            assert.equal(download.suggestedFilename(), 'download-test-presolved.mps');
            const bytes = fs.readFileSync(await download.path());
            assert.match(bytes.toString(), /ENDATA/);
            const parsed = await page.evaluate(async bytes => API.parseModel(new File([new Uint8Array(bytes)], 'downloaded.mps')), Array.from(bytes));
            assert.ok(parsed.variables.length <= 1);
            await page.locator('#presolve-btn').click();
            await button.waitFor({state:'hidden'});
            console.log(`${solver}: download works and clears on returning to Original`);
        }
    } finally {
        await browser.close();
    }
})().catch(err => {console.error(err); process.exitCode = 1;}).finally(() => server.close());
