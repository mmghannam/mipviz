// api.js — WASM API layer

const API = (() => {
    let Module = null;
    let wasmReady = false;
    let wasmReadyPromise = MipVizWasm({ locateFile: path => path + "?v=params2" }).then(mod => {
        Module = mod;
        wasmReady = true;
    });

    async function ensureReady() {
        if (!wasmReady) await wasmReadyPromise;
    }

    // Helper: pass string to WASM, return pointer + length
    function writeString(str) {
        const bytes = new TextEncoder().encode(str);
        const ptr = Module._mipviz_alloc(bytes.length);
        Module.HEAPU8.set(bytes, ptr);
        return { ptr, len: bytes.length };
    }

    function freeStr(s) {
        Module._mipviz_free(s.ptr, s.len);
    }

    // Read result JSON from WASM static buffer
    function readResult() {
        const ptr = Module._mipviz_result_ptr();
        const len = Module._mipviz_result_len();
        const str = Module.UTF8ToString(ptr, len);
        Module._mipviz_free_result();
        return JSON.parse(str);
    }

    // A blank request describes the loaded build. Presets return only differences.
    function solverParameters(solver, settings = '') {
        const input = writeString(settings);
        try {
            const get = solver === 'highs' ? Module._mipviz_highs_parameters : Module._mipviz_scip_parameters;
            const status = get(input.ptr, input.len);
            const result = readResult();
            if (status !== 0) throw new Error(result.error);
            return result;
        } finally {
            freeStr(input);
        }
    }

    // Write file bytes to Emscripten virtual FS and return the path
    function writeToVFS(bytes, filename) {
        const path = '/tmp/' + filename;
        Module.FS.writeFile(path, new Uint8Array(bytes));
        return path;
    }

    function inputFilename(file) {
        const name = file.name.toLowerCase().replace(/\.gz$/, '');
        const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
        return 'input' + extension;
    }

    // Decompress gzipped ArrayBuffer using DecompressionStream
    async function decompressGzip(buffer) {
        const ds = new DecompressionStream('gzip');
        const stream = new Blob([buffer]).stream().pipeThrough(ds);
        return new Response(stream).text();
    }

    // --- Public API ---

    async function parseModel(file) {
        await ensureReady();
        const filename = inputFilename(file);
        const isMps = filename === 'input.mps';
        const stream = file.name.toLowerCase().endsWith('.gz')
            ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream();
        const response = new Response(stream);
        // Binary NL records must never be round-tripped through UTF-8.
        const path = isMps ? null : writeToVFS(await response.arrayBuffer(), filename);
        const data = writeString(isMps ? await response.text() : path);
        const name = writeString(file.name);
        let status;
        try {
            const parseFn = isMps ? Module._mipviz_parse_model : Module._mipviz_parse_model_scip;
            status = parseFn(data.ptr, data.len, name.ptr, name.len);
        } finally {
            freeStr(data);
            freeStr(name);
            if (path) Module.FS.unlink(path);
        }

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Parse failed');
        return attachExpressionTerms(result);
    }

    function attachExpressionTerms(result) {
        // Reuse the viewer's variable links and incidence filters without
        // assigning a fictitious linear coefficient to nonlinear occurrences.
        for (const row of result.constraints) {
            if (!row.expression && !row.native) continue;
            const support = new Set(row.native?.support);
            for (const node of row.expression || []) {
                if (node.Var !== undefined) support.add(node.Var);
            }
            row.terms = Array.from(support, i => ({
                var_index: i, var_name: result.variables[i].name,
                var_type: result.variables[i].var_type, coeff: null
            }));
        }
        return result;
    }

    async function presolveModel(file, solver = 'scip') {
        await ensureReady();
        const buffer = /\.gz$/i.test(file.name)
            ? await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
            : await file.arrayBuffer();
        const path = writeToVFS(buffer, inputFilename(file));
        const pathStr = writeString(path);
        const name = writeString(file.name);
        const outputs = ['/tmp/presolved.mps', '/tmp/presolved.cip'];
        function clearOutputs() {
            for (const output of outputs) {
                try { Module.FS.unlink(output); } catch (_) {}
            }
        }
        clearOutputs();
        try {
            const presolveFn = solver === 'scip'
                ? Module._mipviz_presolve_model_scip
                : Module._mipviz_presolve_model;
            const status = presolveFn(pathStr.ptr, pathStr.len, name.ptr, name.len);
            const result = readResult();
            if (status !== 0) throw new Error(result.error || 'Presolve failed');
            const output = result.presolve?.format === 'cip' ? outputs[1] : outputs[0];
            const bytes = Module.FS.readFile(output);
            result.presolved_file = new Blob([bytes], { type: 'application/octet-stream' });
            return attachExpressionTerms(result);
        } finally {
            freeStr(pathStr);
            freeStr(name);
            Module.FS.unlink(path);
            clearOutputs();
        }
    }

    async function getReductions(file) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const status = Module._mipviz_get_reductions(pathStr.ptr, pathStr.len);
        freeStr(pathStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Reductions failed');
        return result;
    }

    async function getReductionsCub(file) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const status = Module._mipviz_get_reductions_cub(pathStr.ptr, pathStr.len);
        freeStr(pathStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'cub reductions failed');
        return result;
    }

    async function solveRootLp(file, presolved, solver, params) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const solverStr = writeString(solver || 'highs');
        const paramsStr = writeString(params || '');
        const status = Module._mipviz_solve_root_lp(
            pathStr.ptr, pathStr.len, presolved ? 1 : 0, solverStr.ptr, solverStr.len,
            paramsStr.ptr, paramsStr.len
        );
        freeStr(pathStr);
        freeStr(solverStr);
        freeStr(paramsStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'LP solve failed');
        return result;
    }

    /**
     * Solve the LP relaxation plus user-provided extra rows (derived cuts).
     * `presolved` + `solver` select which variable-index space the rows use:
     *   - false: original file (HiGHS reads it raw).
     *   - true,"highs": HiGHS presolve.
     *   - true,"scip": SCIP presolve (matches modelData when SCIP solver is selected).
     * extraRows: [{lower: number|null, upper: number|null, coeffs: [[col, coef], …]}, …]
     */
    async function solveLpWithExtraRows(file, presolved, solver, extraRows, params) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const solverStr = writeString(solver || 'highs');
        const rowsJson = writeString(JSON.stringify(extraRows));
        const paramsStr = writeString(params || '');
        const status = Module._mipviz_solve_lp_with_extra_rows(
            pathStr.ptr, pathStr.len, presolved ? 1 : 0, solverStr.ptr, solverStr.len,
            rowsJson.ptr, rowsJson.len, paramsStr.ptr, paramsStr.len
        );
        freeStr(pathStr);
        freeStr(solverStr);
        freeStr(rowsJson);
        freeStr(paramsStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'LP solve with extra rows failed');
        return result;
    }

    async function solveConstraintSubset(file, indices, lpMode, params) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const indicesJson = writeString(JSON.stringify(indices));
        const paramsStr = writeString(params || '');
        const status = Module._mipviz_solve_constraint_subset(
            pathStr.ptr, pathStr.len, indicesJson.ptr, indicesJson.len, lpMode ? 1 : 0,
            paramsStr.ptr, paramsStr.len
        );
        freeStr(pathStr);
        freeStr(indicesJson);
        freeStr(paramsStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Constraint subset solve failed');
        return result;
    }

    async function getCliques(file) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const status = Module._mipviz_get_cliques(pathStr.ptr, pathStr.len);
        freeStr(pathStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Get cliques failed');
        return result;
    }

    async function getCliquesImplications(file, solver = 'scip') {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const fn_ = solver === 'scip'
            ? Module._mipviz_get_cliques_scip
            : Module._mipviz_get_cliques_highs;
        if (typeof fn_ !== 'function') {
            freeStr(pathStr);
            throw new Error('WASM rebuild required — cliques/implications not available in current binary');
        }
        const status = fn_(pathStr.ptr, pathStr.len);
        freeStr(pathStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Cliques extraction failed');
        return result;
    }

    /**
     * Extract HiGHS root-node cuts: runs the MIP with internal presolve off
     * and the cut-pool callback registered, interrupts after the first root
     * separation round, and returns the captured cut pool.
     * Cuts are in original-model column space (presolve is forced off).
     * Returns: { num_cuts, num_cols, cuts: [{lower, upper, coeffs:[[col, coef], …]}, …] }
     */
    async function getRootCutsHighs(file, params) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const paramsStr = writeString(params || '');
        const status = Module._mipviz_get_root_cuts(
            pathStr.ptr, pathStr.len, paramsStr.ptr, paramsStr.len
        );
        freeStr(pathStr);
        freeStr(paramsStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Root-cut extraction failed');
        return result;
    }

    /**
     * Extract SCIP root-node cuts via a NODEFOCUSED event handler.
     * SCIP presolve is disabled so cut indices match the loaded model.
     */
    async function getRootCutsScip(file, params) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const paramsStr = writeString(params || '');
        const status = Module._mipviz_get_root_cuts_scip(
            pathStr.ptr, pathStr.len, paramsStr.ptr, paramsStr.len
        );
        freeStr(pathStr);
        freeStr(paramsStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'SCIP root-cut extraction failed');
        return result;
    }

    async function getSymmetry(file) {
        await ensureReady();
        let buffer = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith('.gz')) {
            const text = await decompressGzip(buffer);
            buffer = new TextEncoder().encode(text).buffer;
        }
        const path = writeToVFS(buffer, inputFilename(file));

        const pathStr = writeString(path);
        const status = Module._mipviz_get_symmetry_scip(pathStr.ptr, pathStr.len);
        freeStr(pathStr);

        const result = readResult();
        if (status !== 0) throw new Error(result.error || 'Symmetry extraction failed');
        return result;
    }

    return {
        ensureReady,
        solverParameters,
        parseModel,
        presolveModel,
        getReductions,
        getReductionsCub,
        getCliques,
        solveRootLp,
        solveLpWithExtraRows,
        solveConstraintSubset,
        getCliquesImplications,
        getSymmetry,
        getRootCutsHighs,
        getRootCutsScip,
    };
})();
