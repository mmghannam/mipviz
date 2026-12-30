// Load this script from the MIPViz installation that should receive the model.
(() => {
    const viewer = new URL('./', document.currentScript.src);

    async function open({ filename, content }) {
        if (!/^[^/\\\x00-\x1f]+\.(mps|lp|nl|qs)(\.(gz|xz))?$/i.test(filename)) {
            throw new Error('Expected an .mps, .lp, .nl or .qs filename, optionally ending in .gz or .xz.');
        }
        if (typeof content !== 'string' && !(content instanceof Blob) &&
            !(content instanceof ArrayBuffer) && !ArrayBuffer.isView(content)) {
            throw new Error('Expected model text, a Blob or binary data.');
        }
        const file = new File([content], filename);
        const url = new URL(viewer);
        url.hash = 'from=' + encodeURIComponent(location.origin);
        const popup = window.open(url.href, '_blank');
        if (!popup) throw new Error('Allow popups and call MipViz.open from a click handler.');

        return new Promise((resolve, reject) => {
            let port;
            const timer = setTimeout(() => finish('MIPViz did not respond within 120 seconds.'), 120000);
            function finish(error) {
                clearTimeout(timer);
                window.removeEventListener('message', ready);
                port?.close();
                if (error) reject(new Error(error));
                else resolve();
            }
            function ready(event) {
                if (event.source !== popup || event.origin !== viewer.origin ||
                    event.data !== 'mipviz:ready' || !event.ports.length) return;
                window.removeEventListener('message', ready);
                port = event.ports[0];
                port.onmessage = event => finish(event.data.error);
                port.postMessage(file);
            }
            window.addEventListener('message', ready);
        });
    }
    window.MipViz = { open };
})();
