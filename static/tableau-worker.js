// Keep simplex solves off the UI thread. Load the wrapper and WASM together,
// including when an older worker is replaced after a protocol mismatch.
const workerUrl = new URL(self.location.href);
const revision = workerUrl.searchParams.get('v') || 'tableau-fractional-1';
const assetRevision = revision + (workerUrl.searchParams.get('refresh') || '');
importScripts('mipviz_wasm.js?v=' + encodeURIComponent(assetRevision));
const ready = MipVizWasm({
    print() {}, printErr() {},
    locateFile(path) {
        const url = new URL(path, self.location.href);
        url.searchParams.set('v', assetRevision);
        return url.href;
    },
});
onmessage = async function(event) {
    const {id, request} = event.data;
    try {
        const mod = await ready;
        const bytes = new TextEncoder().encode(JSON.stringify(request));
        const ptr = mod._mipviz_alloc(bytes.length);
        mod.HEAPU8.set(bytes, ptr);
        let code;
        try { code = mod._mipviz_explore_tableau(ptr, bytes.length); }
        finally { mod._mipviz_free(ptr, bytes.length); }
        let result;
        try { result = JSON.parse(mod.UTF8ToString(mod._mipviz_result_ptr(), mod._mipviz_result_len())); }
        finally { mod._mipviz_free_result(); }
        if (code !== 0) throw new Error(result.error || 'SCIP tableau solve failed');
        postMessage({id, result});
    } catch (error) {
        postMessage({id, error: error.message});
    }
};
