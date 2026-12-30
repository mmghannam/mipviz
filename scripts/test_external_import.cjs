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
const { gzipSync } = require('node:zlib');
const mps = 'NAME SAMPLE\nROWS\n N OBJ\n G C1\nCOLUMNS\n    x OBJ 1 C1 1\nRHS\n    RHS C1 1\nBOUNDS\n UP BND x 2\nENDATA\n';
const lp = 'Minimize\n obj: x\nSubject To\n c1: x >= 1\nEnd\n';
// LP above compressed with xz -c (CRC64). No xz executable needed to run tests.
const xz = Buffer.from('/Td6WFoAAATm1rRGBMAwLCEBFgAAAAAAAAAAAFaDTlYBACtNaW5pbWl6ZQogb2JqOiB4ClN1YmplY3QgVG8KIGMxOiB4ID49IDEKRW5kCgCYeAP7ePIs0wABTCzB2ZJOH7bzfQEAAAAABFla', 'base64');
let viewer;
const source = http.createServer((req, res) => {
    if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html');
        return res.end(`<script src="${viewer}mipviz-sdk.js"></script>
            <button onclick="window.result = MipViz.open(model).then(() => 'ok', e => e.message)">Open</button>`);
    }
    if (req.url !== '/blocked.lp') res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.url === '/model.mps.gz?a=1&b=2' && !req.headers.cookie && !req.headers.referer) {
        return res.end(gzipSync(mps));
    }
    if (req.url === '/remote.lp.xz') return res.end(xz);
    if (req.url === '/large.lp.gz') return res.end(gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1)));
    if (req.url === '/encoded.lp.gz') {
        res.setHeader('Content-Encoding', 'gzip');
        return res.end(gzipSync(lp));
    }
    res.writeHead(404).end();
});
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1',
    () => resolve('http://127.0.0.1:' + server.address().port + '/')));
(async () => {
    viewer = await listen(server);
    const origin = await listen(source);
    const browser = await chromium.launch();
    try {
        const context = await browser.newContext();
        context.setDefaultTimeout(10000);
        await context.route(/^https:/, route => route.abort());
        await context.addCookies([{ name: 'private', value: 'test', url: origin }]);
        const page = await context.newPage();
        async function verify(tab, name) {
            await tab.locator('#results-section').waitFor();
            assert.equal(await tab.locator('#model-name').textContent(), name);
            assert.equal(await tab.evaluate(() => modelData.variables.length), 1);
            assert.equal(await tab.evaluate(() => localStorage.getItem('mipviz_recents')), null);
            assert.equal(tab.url(), viewer);
        }
        const link = path => viewer + '#url=' + encodeURIComponent(origin + path);
        await page.goto(link('model.mps.gz?a=1&b=2'));
        await verify(page, 'model');
        await page.goto(link('encoded.lp.gz'));
        await page.waitForFunction(() => document.querySelector('#model-name').textContent === 'encoded');
        await verify(page, 'encoded');
        await page.goto(link('remote.lp.xz'));
        await page.waitForFunction(() => document.querySelector('#model-name').textContent === 'remote');
        await verify(page, 'remote');
        assert.equal(await page.evaluate(() => currentUploadFile.text()), lp);
        const raw = 'https://raw.githubusercontent.com/org/repo/main/models/large.mps.gz';
        const media = 'https://media.githubusercontent.com/media/org/repo/main/models/large.mps.gz';
        const data = gzipSync(mps);
        const hash = require('node:crypto').createHash('sha256').update(data).digest('hex');
        let size = data.length, oid = hash;
        const downloads = [];
        await context.route('https://*.githubusercontent.com/**/large.mps.gz*', route => {
            const req = route.request();
            downloads.push(req);
            const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;
            return route.fulfill({headers: {'Access-Control-Allow-Origin': '*'},
                body: req.url() === media ? data : pointer});
        });
        const githubLink = viewer + '#url=' + encodeURIComponent(raw + '?raw=true');
        await page.goto(githubLink);
        await verify(page, 'large');
        assert.deepEqual(downloads.map(r => r.url()), [raw + '?raw=true', media]);
        assert.ok(downloads.every(r => !r.headers().referer && !r.headers().cookie));
        oid = '0'.repeat(64);
        await page.goto(githubLink);
        await page.locator('#upload-status.error').waitFor();
        assert.match(await page.locator('#upload-status').textContent(), /checksum/);
        size = 64 * 1024 * 1024 + 1;
        await page.goto(githubLink);
        await page.locator('#upload-status.error').waitFor();
        assert.match(await page.locator('#upload-status').textContent(), /64 MiB/);
        assert.equal(downloads.filter(r => r.url() === media).length, 2);
        console.log('GitHub LFS import, checksum and size limits passed');
        for (const [url, pattern] of [[link('blocked.lp'), /CORS/], [link('missing.lp'), /404/],
            [link('large.lp.gz'), /64 MiB/], [link('bad.exe'), /filename/], [viewer + '#url=file:///test.lp', /HTTPS/]]) {
            await page.goto(url);
            await page.locator('#upload-status.error').waitFor();
            assert.match(await page.locator('#upload-status').textContent(), pattern);
        }
        console.log('URL imports, compression, credentials and errors passed');
        await page.goto(origin);
        for (const [filename, content, expected] of [['generated.lp', lp, 'ok'],
            ['diagonal.qs', '1 1\n1 1 -2\n', 'ok'],
            ['sdk.lp.xz', [...xz], 'ok'], ['broken.lp.xz', 'invalid', /Could not decompress/],
            ['binary.mps.gz', [...gzipSync(mps)], 'ok'], ['bad.lp.gz', 'invalid', /.+/]]) {
            await page.evaluate(({filename, content}) => {
                window.model = {filename, content: Array.isArray(content) ? new Uint8Array(content) : content};
            }, {filename, content});
            const popup = page.waitForEvent('popup');
            await page.getByText('Open').click();
            const tab = await popup;
            const result = await page.evaluate(() => window.result);
            if (expected === 'ok') {
                assert.equal(result, 'ok');
                await verify(tab, filename.split('.')[0]);
            } else {
                assert.notEqual(result, 'ok');
                assert.match(result, expected);
                await tab.locator('#upload-status.error').waitFor();
            }
            await tab.close();
        }
        console.log('Cross-origin SDK imports and error replies passed');
        await page.goto(viewer);
        await page.locator('#file-input').setInputFiles({name: 'local.lp.xz', mimeType: 'application/x-xz', buffer: xz});
        await page.locator('#results-section').waitFor();
        assert.equal(await page.evaluate(() => currentUploadFile.name), 'local.lp');
        assert.equal(await page.evaluate(() => currentUploadFile.text()), lp);
        assert.equal(await page.locator('#download-btn').getAttribute('download'), 'local.lp.xz');
        await page.reload();
        await page.locator('.recent-upload').click();
        await page.locator('#results-section').waitFor();
        assert.equal(await page.evaluate(() => currentUploadFile.text()), lp);
        console.log('Local XZ upload and reopening passed');
    } finally {
        await browser.close();
    }
})().catch(err => {console.error(err); process.exitCode = 1;}).finally(() => {
    server.close();
    source.close();
});
