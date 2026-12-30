// External models use the local upload parser without entering the recent-file cache.
const modelImport = (() => {
    const limit = 64 * 1024 * 1024;

    function webUrl(value) {
        const url = new URL(value);
        const loopback = ['localhost', '127.0.0.1', '[::1]'];
        const local = loopback.includes(location.hostname) && loopback.includes(url.hostname);
        if ((!local && loopback.includes(url.hostname)) || url.username || url.password ||
            !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
            throw new Error('Use an HTTPS URL without embedded credentials.');
        }
        return url;
    }

    function checkName(name) {
        if (!/^[^/\\\x00-\x1f]+\.(mps|lp|nl|qs)(\.(gz|xz))?$/i.test(name)) {
            throw new Error('Expected an .mps, .lp, .nl or .qs filename, optionally ending in .gz or .xz.');
        }
    }

    async function boundedBlob(stream) {
        const reader = stream.getReader();
        const chunks = [];
        let size = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) return new Blob(chunks);
            size += value.byteLength;
            if (size > limit) {
                reader.cancel().catch(() => {});
                throw new Error('External models are limited to 64 MiB before and after decompression.');
            }
            chunks.push(value);
        }
    }

    async function fetchBlob(url) {
        let response;
        try {
            response = await fetch(url, {
                credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(60000)
            });
        } catch {
            throw new Error('Download failed. Check the URL and whether the host allows cross-origin requests (CORS).');
        }
        if (!response.ok || !response.body) throw new Error('Download failed (HTTP ' + response.status + ').');
        return boundedBlob(response.body);
    }

    // GitHub raw links can return a Git LFS pointer with HTTP 200. Derive
    // the media path from the original URL, never from downloaded content.
    async function resolveGitHubLfs(url, blob) {
        if (url.origin !== 'https://raw.githubusercontent.com' || blob.size > 1024) return blob;
        const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)\r?\n?$/.exec(await blob.text());
        if (!pointer) return blob;
        const size = Number(pointer[2]);
        if (size > limit) throw new Error('Git LFS model exceeds the 64 MiB external file limit.');
        const media = new URL('https://media.githubusercontent.com/media' + url.pathname);
        const file = await fetchBlob(media);
        if (file.size !== size) throw new Error('Git LFS download has an unexpected size.');
        const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        if (hash !== pointer[1]) throw new Error('Git LFS download failed checksum verification.');
        return file;
    }

    async function download(params) {
        const url = webUrl(params.url);
        const name = params.filename || decodeURIComponent(url.pathname.split('/').pop());
        checkName(name);
        setStatus('Downloading ' + name + '…', 'loading');
        const blob = await resolveGitHubLfs(url, await fetchBlob(url));
        // Some hosts use Content-Encoding: gzip, which fetch already decodes.
        const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
        const compressed = magic[0] === 31 && magic[1] === 139;
        return new File([blob], compressed ? name : name.replace(/\.gz$/i, ''));
    }

    async function load(params) {
        let port;
        uploadSection.classList.add('hidden');
        heroSection.classList.add('hidden');
        history.replaceState(null, '', location.pathname + location.search);
        try {
            let file;
            if (params.url !== undefined) {
                file = await download(params);
            } else {
                const origin = webUrl(params.from).origin;
                if (!window.opener || origin !== params.from) throw new Error('Open this model from the sending website.');
                setStatus('Waiting for a model from ' + origin + '…', 'loading');
                // Only the opener at the specified origin receives the private reply port.
                const channel = new MessageChannel();
                port = channel.port1;
                window.opener.postMessage('mipviz:ready', origin, [channel.port2]);
                window.opener = null;
                file = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('No model received.')), 30000);
                    port.onmessage = event => {
                        clearTimeout(timer);
                        port.onmessage = null;
                        if (typeof event.data?.error === 'string') reject(new Error(event.data.error));
                        else resolve(event.data);
                    };
                });
            }
            if (!(file instanceof File)) throw new Error('Expected a model file.');
            checkName(file.name);
            await uploadFile(file, { external: true });
            port?.postMessage({ ok: true });
        } catch (err) {
            uploadSection.classList.remove('hidden');
            heroSection.classList.remove('hidden');
            setStatus('Import failed: ' + err.message, 'error');
            port?.postMessage({ error: err.message });
        } finally {
            port?.close();
        }
    }
    async function unpack(file, external) {
        if (external && file.size > limit) throw new Error('External files are limited to 64 MiB.');
        if (!/\.(gz|xz)$/i.test(file.name)) return file;
        const xz = /\.xz$/i.test(file.name);
        try {
            const stream = xz
                ? new window['xz-decompress'].XzReadableStream(file.stream())
                : file.stream().pipeThrough(new DecompressionStream('gzip'));
            const blob = external ? await boundedBlob(stream) : await new Response(stream).blob();
            return new File([blob], file.name.slice(0, -3), { type: 'text/plain' });
        } catch (error) {
            throw new Error('Could not decompress ' + file.name + ': ' + error.message);
        }
    }

    return { load, unpack };
})();
