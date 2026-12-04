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
        const mps = 'NAME RECENTTEST\nROWS\n N OBJ\n G C1\nCOLUMNS\n    x OBJ 1 C1 1\nRHS\n    RHS C1 1\nBOUNDS\n UP BND x 2\nENDATA\n';
        const buffer = Buffer.from('* padding for large upload\n'.repeat(100000) + mps);
        assert.ok(buffer.length > 2 * 1024 * 1024);
        await page.locator('#file-input').setInputFiles({name: 'large-recent.mps', mimeType: 'text/plain', buffer});
        await page.waitForFunction(() => !document.querySelector('#results-section').classList.contains('hidden') && document.querySelector('#model-name').textContent === 'large-recent');
        // Reload removes the in-memory cache: reopening must use IndexedDB.
        await page.reload();
        await page.locator('.recent-upload').click();
        await page.waitForFunction(() => !document.querySelector('#results-section').classList.contains('hidden') && document.querySelector('#model-name').textContent === 'large-recent');
        assert.equal(await page.evaluate(() => currentUploadFile.size), buffer.length);
        console.log('Large uploaded instance reopens after reload');
        // Old localStorage entries still open and are migrated to IndexedDB.
        await page.evaluate(text => {
            localStorage.setItem('mipviz_file:legacy.mps', text);
            localStorage.setItem('mipviz_recents', JSON.stringify([{name: 'legacy', source: 'upload', fileName: 'legacy.mps'}]));
        }, mps);
        await page.reload();
        await page.locator('.recent-upload').click();
        await page.waitForFunction(() => !document.querySelector('#results-section').classList.contains('hidden') && document.querySelector('#model-name').textContent === 'legacy');
        assert.equal(await page.evaluate(() => localStorage.getItem('mipviz_file:legacy.mps')), null);
        console.log('Legacy localStorage upload reopens and migrates');
        await page.evaluate(() => {
            localStorage.setItem('mipviz_recents', JSON.stringify([{name: 'missing', source: 'upload', fileName: 'missing.mps'}]));
        });
        await page.reload();
        await page.locator('.recent-upload').click();
        await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Upload it again'));
        assert.equal(await page.locator('.recent-upload').count(), 1);
        console.log('Missing cached uploads show a recovery message');
        await page.evaluate(async () => {
            uploadedFileStore = async function() {throw new Error('Storage unavailable');};
            const file = new File(['session contents'], 'session.mps');
            if (await cacheUploadedFile(file)) throw new Error('Should report persistence failure');
            const cached = await getCachedUpload(file.name);
            if (await cached.text() !== 'session contents') throw new Error('Session fallback lost upload');
        });
        console.log('Session fallback works when persistent storage is unavailable');
    } finally {
        await browser.close();
    }
})().catch(err => {console.error(err); process.exitCode = 1;}).finally(() => server.close());
