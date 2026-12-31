// Web Worker for MIP solving — runs SCIP or HiGHS in background thread
// Log lines stream back via postMessage({type: 'log', line: ...})

importScripts('mipviz_wasm.js?v=params2');

let Module = null;

MipVizWasm({ locateFile: path => path + "?v=params2" }).then(mod => {
    Module = mod;
    postMessage({ type: 'ready' });
}).catch(err => {
    postMessage({ type: 'error', message: 'Failed to load WASM: ' + err });
});

onmessage = function(e) {
    if (e.data.type !== 'solve') return;

    const { fileBytes, fileName, solver, params } = e.data;

    // Write file to Emscripten FS
    const name = fileName.toLowerCase().replace(/\.gz$/, '');
    if (name.endsWith('.nl') && solver !== 'scip') {
        postMessage({ type: 'error', message: 'NL models require SCIP' });
        return;
    }
    const path = name.endsWith('.nl') ? '/tmp/solve.nl' : name.endsWith('.mps') ? '/tmp/solve.mps' : '/tmp/solve.lp';
    Module.FS.writeFile(path, new Uint8Array(fileBytes));

    // Allocate path
    const pathBytes = new TextEncoder().encode(path);
    const pathPtr = Module._mipviz_alloc(pathBytes.length);
    Module.HEAPU8.set(pathBytes, pathPtr);

    // Allocate params
    const paramsBytes = new TextEncoder().encode(params || '');
    const paramsPtr = paramsBytes.length > 0 ? Module._mipviz_alloc(paramsBytes.length) : 0;
    if (paramsBytes.length > 0) Module.HEAPU8.set(paramsBytes, paramsPtr);

    const solveFn = solver === 'scip' ? Module._mipviz_solve_mip_scip : Module._mipviz_solve_mip;
    const status = solveFn(pathPtr, pathBytes.length, paramsPtr, paramsBytes.length);
    Module._mipviz_free(pathPtr, pathBytes.length);
    if (paramsBytes.length > 0) Module._mipviz_free(paramsPtr, paramsBytes.length);

    // Read result
    const resultPtr = Module._mipviz_result_ptr();
    const resultLen = Module._mipviz_result_len();
    const resultStr = Module.UTF8ToString(resultPtr, resultLen);
    Module._mipviz_free_result();

    let result = {};
    try { result = JSON.parse(resultStr); } catch (_) {}

    if (status !== 0 || result.error) {
        postMessage({ type: 'error', message: result.error || 'Solver failed (code ' + status + ')' });
    } else {
        postMessage({ type: 'done', status, result });
    }
};
