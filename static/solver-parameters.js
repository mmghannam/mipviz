// The solve worker still receives a native settings file. Keep comments and
// untouched assignments when switching between the two views.
const parameterLinks = new Map([
    ['#parameters', 'scip'], ['#parameters=limits', 'scip'], ['#parameters=highs', 'highs']
]);

const openSolverParameters = (() => {
    const $ = id => document.getElementById('sp-' + id);
    const dialog = document.getElementById('solver-params');
    const source = $('source'), search = $('search'), rows = $('rows');
    const scipCommon = ['limits/time', 'limits/gap', 'limits/nodes', 'limits/solutions',
        'limits/memory', 'limits/absgap', 'randomization/randomseedshift',
        'presolving/maxrounds', 'separating/maxroundsroot', 'numerics/feastol',
        'display/verblevel', 'display/freq'];
    // Labels are for display only. SCIP uses seconds, fractional gaps and MB.
    const shortcuts = {
        'limits/time': {'10 s': '10', '1 min': '60', '5 min': '300', '1 h': '3600'},
        'limits/gap': {'0%': '0', '0.1%': '0.001', '1%': '0.01', '5%': '0.05'},
        'limits/nodes': {'Root only': '1', '1k': '1000', '10k': '10000', 'No limit': '-1'},
        'limits/solutions': {'First': '1', '10': '10', '100': '100', 'No limit': '-1'},
        'limits/memory': {'256 MB': '256', '512 MB': '512', '1024 MB': '1024'}
    };
    shortcuts.time_limit = shortcuts['limits/time'];
    shortcuts.mip_rel_gap = shortcuts['limits/gap'];
    shortcuts.mip_max_nodes = {'Root only': '1', '1k': '1000', '10k': '10000'};
    shortcuts.mip_max_improving_sols = {'First': '1', '10': '10', '100': '100'};
    const highsCommon = ['time_limit', 'mip_rel_gap', 'mip_max_nodes', 'mip_abs_gap',
        'mip_max_improving_sols', 'random_seed', 'mip_heuristic_effort', 'mip_detect_symmetry',
        'mip_feasibility_tolerance', 'primal_feasibility_tolerance', 'dual_feasibility_tolerance',
        'output_flag'];
    const highsControls = {solver: 'LP solver', presolve: 'Presolve',
        mip_lp_solver: 'MIP LP solver', run_crossover: 'IPM crossover'};
    function highsGroup(name) {
        if (/^(time_limit|objective_(bound|target)|mip_(abs_gap|rel_gap|max_(nodes|improving_sols|leaves|stall_nodes))|.+_iteration_limit)$/.test(name)) return 'limits';
        if (name.startsWith('mip_heuristic')) return 'heuristics';
        if (name.startsWith('mip_separation')) return 'separating';
        if (name.startsWith('mip_')) return 'MIP';
        if (name.includes('presolve')) return 'presolving';
        if (name.includes('simplex') || name.startsWith('factor_')) return 'simplex';
        if (/^(ip[mx]|hipo|run_crossover|start_crossover)/.test(name)) return 'Interior point';
        if (name.startsWith('pdlp_')) return 'PDLP';
        if (name.startsWith('qp_')) return 'QP';
        if (/tolerance|scale|infinite|matrix_value/.test(name)) return 'numerics';
        if (/file|^write_|^log_|_log$|output_flag/.test(name)) return 'Files and logs';
        return 'general';
    }
    const emphasis = {
        '': ['Default', 'Use SCIP defaults as the starting point.'],
        feasibility: ['Feasibility', 'Focus on finding feasible solutions quickly.'],
        optimality: ['Optimality', 'Focus on proving optimality.'],
        numerics: ['Numerics', 'Increase numerical safeguards.'],
        easycip: ['Easy CIP', 'Reduce overhead for easy instances.'],
        hardlp: ['Hard LP', 'Adapt the search to expensive LP relaxations.'],
        cpsolver: ['CP solver', 'Use constraint programming style search without LP relaxations.'],
        counter: ['Counter', 'Use settings designed for counting feasible solutions.'],
        benchmark: ['Benchmark', 'Disable precautionary memory saving for benchmarks.']
    };
    const groups = ['global', 'heuristics', 'presolving', 'separating'];
    const selectors = new Map();
    const categories = new Map();
    const catalogs = new Map();
    let solver, highs, suffix;
    let catalog, selected, lines, overrides, baseline, matching, limit;
    const label = s => s.charAt(0).toUpperCase() + s.slice(1);
    function element(tag, text, cls) {
        const node = document.createElement(tag);
        if (text !== undefined) node.textContent = text;
        if (cls) node.className = cls;
        return node;
    }
    function status(message, error = false) {
        $('status').textContent = message;
        $('status').classList.toggle('sp-error', error);
    }
    function mode(raw) {
        $('browser').hidden = raw;
        $('raw').hidden = !raw;
        $('text').setAttribute('aria-pressed', raw);
        $('explore').setAttribute('aria-pressed', !raw);
        (raw ? source : search).focus();
    }
    function setupScip() {
        for (const group of groups) {
            const field = element('label', group === 'global' ? 'Emphasis' : label(group));
            const select = element('select');
            select.id = 'sp-' + group;
            if (group === 'global') {
                for (const [value, [title]] of Object.entries(emphasis)) select.add(new Option(title, value));
            } else {
                for (const key of ['', 'aggressive', 'fast', 'off', 'default']) {
                    select.add(new Option(label(key), key));
                }
            }
            selectors.set(group, select);
            field.append(select);
            $('presets').append(field);
            select.onchange = () => {
                // Global emphasis resets SCIP settings. Apply plugin presets
                // afterwards, and finally the user's explicit overrides.
                const header = [];
                for (const [key, input] of selectors) {
                    if (input.value) header.push('emphasis: ' + (key === 'global' ? '' : key + ' ') + input.value);
                }
                const body = lines.map(line => line.preset ? line.comment : line.text)
                    .filter(text => text !== undefined);
                source.value = [...header, ...body].join('\n').trim();
                const trigger = document.activeElement;
                explore();
                if ($('raw').hidden) trigger.focus();
            };
        }
    }
    function setupHighs() {
        for (const [name, title] of Object.entries(highsControls)) {
            const field = element('label', title);
            const select = element('select');
            select.id = 'sp-quick-' + name;
            select.setAttribute('aria-label', title);
            for (const value of catalog[name].range) {
                select.add(new Option(value === 'choose' ? 'Automatic' : value === 'simplex' ? 'Simplex' : value.toUpperCase(), value));
            }
            select.onchange = () => {
                edit(name, select.value === catalog[name].value ? undefined : select.value);
                render();
            };
            selectors.set(name, select);
            field.append(select);
            $('presets').append(field);
        }
    }
    function setup() {
        if (!catalogs.has(solver)) catalogs.set(solver, API.solverParameters(solver));
        catalog = catalogs.get(solver);
        selectors.clear();
        categories.clear();
        for (const id of ['presets', 'category', 'nav']) $(id).replaceChildren();
        if (highs) setupHighs();
        else setupScip();
        const common = highs ? highsCommon : scipCommon;
        const all = Object.keys(catalog);
        categories.set('Common', common.filter(k => catalog[k]));
        categories.set('limits', []);
        categories.set('Modified', []);
        categories.set('All parameters', all);
        for (const name of all) {
            const group = highs ? highsGroup(name) : name.split('/')[0];
            if (!categories.has(group)) categories.set(group, []);
            categories.get(group).push(name);
        }
        const limits = categories.get('limits');
        const frequent = common.filter(k => limits.includes(k));
        categories.set('limits', [...frequent, ...limits.filter(k => !frequent.includes(k))]);
        for (const [key, values] of categories) {
            const button = element('button', label(key));
            button.dataset.key = key;
            const count = element('span', values.length);
            if (key === 'Modified') count.id = 'sp-modified';
            button.append(count);
            button.onclick = () => choose(key);
            $('nav').append(button);
            $('category').add(new Option(label(key), key));
        }
    }

    function validate(param, value) {
        if (highs && param.kind === 'string' && value.includes('#')) return 'The # character starts a comment.';
        if (param.kind === 'string') return /["\r\n\0]/.test(value) ? 'Use text without double quotes or line breaks.' : '';
        if (['bool', 'char', 'choice'].includes(param.kind)) {
            return param.range.includes(value) ? '' : 'Choose ' + param.range.join(' or ') + '.';
        }
        const real = param.kind === 'real';
        if (highs && real && ['inf', '-inf'].includes(value) && param.range.includes(value)) return '';
        if (real ? !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) : !/^[+-]?\d+$/.test(value)) {
            return real ? 'Enter a number.' : 'Enter an integer.';
        }
        const cast = real ? Number : BigInt;
        const x = cast(value);
        const [low, high] = param.range;
        return (real && !Number.isFinite(x)) || (low !== '-inf' && x < cast(low)) ||
            (high !== 'inf' && x > cast(high)) ? 'Outside the allowed range.' : '';
    }

    function parseHighs() {
        baseline = {};
        lines = source.value.split('\n').map((text, index) => {
            if (/^\s*(#|$)/.test(text)) return {text};
            const fail = msg => { throw new Error('Line ' + (index + 1) + ' · ' + msg); };
            const match = text.match(/^\s*([^\s=#]+)(?:\s*=\s*|\s+)([^#]*?)(?:\s*(#.*))?$/);
            if (!match) fail('Expected name = value.');
            const [, name, raw, comment] = match;
            if (!Object.hasOwn(catalog, name)) fail('Unknown HiGHS option ' + name);
            const p = catalog[name];
            let value = raw.trim();
            if (p.kind === 'bool') {
                if (/^(true|on|yes|1)$/i.test(value)) value = 'true';
                else if (/^(false|off|no|0)$/i.test(value)) value = 'false';
            }
            const error = validate(p, value);
            if (error) fail(name + ' · ' + error);
            overrides.set(name, value);
            return {text, name, comment, fix: ''};
        });
        updateCount();
    }
    function parse() {
        for (const input of selectors.values()) input.value = '';
        overrides = new Map();
        if (highs) return parseHighs();
        const header = [];
        const seen = new Set();
        lines = source.value.split('\n').map((text, index) => {
            const fail = msg => { throw new Error('Line ' + (index + 1) + ' · ' + msg); };
            if (new TextEncoder().encode(text).length > 1022) fail('SCIP settings lines must fit in 1022 bytes.');
            if (/^\s*(#|$)/.test(text)) return {text};
            const preset = text.match(/^\s*emphasis\s*:\s*(?:(heuristics|presolving|separating)\s+)?(\w+)\s*(#.*)?$/);
            if (preset) {
                const group = preset[1] || 'global', value = preset[2];
                if (overrides.size || seen.has(group) || (group === 'global' && seen.size)) {
                    fail('Use one setting per emphasis, global first, before individual parameters.');
                }
                const input = selectors.get(group);
                input.value = group === 'global' && value === 'default' ? '' : value;
                if (input.selectedIndex < 0) fail('Unknown emphasis ' + value);
                seen.add(group);
                header.push(text);
                return {text, preset: true, comment: preset[3]};
            }
            const m = text.match(/^\s*([^\s=]+)\s*=\s*("[^"]*"|[^\s#"]+)(\s+fix)?\s*(#.*)?$/);
            if (!m) fail('Expected name = value.');
            const name = m[1];
            if (!Object.hasOwn(catalog, name)) fail('Unknown SCIP parameter ' + name);
            const param = catalog[name];
            if (param.kind === 'string' && !m[2].startsWith('"')) fail('Enclose strings in double quotes.');
            const value = param.kind === 'string' ? m[2].slice(1, -1) :
                param.kind === 'bool' ? m[2].toUpperCase() : m[2];
            const error = validate(param, value);
            if (error) fail(name + ' · ' + error);
            overrides.set(name, value);
            return {text, name, comment: m[4], fix: m[3] || ''};
        });
        baseline = header.length ? API.solverParameters(solver, header.join('\n') + '\n') : {};
        const active = $('global').value;
        const [title, description] = emphasis[active];
        for (const group of groups.slice(1)) {
            selectors.get(group).options[0].text = 'Follow ' + title;
        }
        $('summary').textContent = description;
        updateCount();
    }

    function updateCount() {
        if (highs) {
            for (const [name, select] of selectors) select.value = overrides.get(name) ?? catalog[name].value;
            $('summary').textContent = overrides.get('solve_relaxation') === 'true'
                ? 'Solve relaxation is on. HiGHS will ignore integrality.'
                : 'Automatic lets HiGHS choose an algorithm for the model.';
        }
        const keys = new Set([...Object.keys(baseline), ...overrides.keys()]);
        categories.set('Modified', [...keys].sort());
        $('modified').textContent = keys.size;
        $('changes').textContent = keys.size + ' modified ›';
        $('changes').disabled = !keys.size;
        status(overrides.size + (overrides.size === 1 ? ' override' : ' overrides'));
    }
    function edit(name, value) {
        // A reset removes all assignments to this key, revealing the preset.
        if (value === undefined) overrides.delete(name);
        else overrides.set(name, value);
        const existing = lines.findLast(line => line.name === name);
        if (!existing && value !== undefined) lines.push({name, fix: ''});
        for (const line of lines) {
            if (line.name !== name) continue;
            if (value === undefined) {
                line.text = line.comment;
                line.name = undefined;
            } else if (!existing || line === existing) {
                const encoded = !highs && catalog[name].kind === 'string' ? '"' + value + '"' : value;
                line.text = name + ' = ' + encoded + line.fix + (line.comment ? ' ' + line.comment : '');
            }
        }
        source.value = lines.map(l => l.text).filter(s => s !== undefined).join('\n').trim();
        updateCount();
    }
    function display(param, value) {
        if (param.kind === 'real' && !value.endsWith('inf')) {
            const n = Number(value);
            return Math.abs(n) >= 1e15 ? n.toExponential().replace('e+', 'e') : String(n);
        }
        return value || '""';
    }
    function row(name) {
        const p = catalog[name];
        const node = element('div', undefined, 'sp-row');
        const info = element('div');
        const title = element('label', name);
        title.htmlFor = 'sp-' + name;
        if (p.advanced) title.append(element('small', 'Advanced'));
        const description = p.kind === 'choice' ? p.description.split(':')[0] + ' · ' + p.range.join(', ') : p.description;
        info.append(title, element('p', description));
        const meta = [p.kind, 'Default ' + display(p, p.value)];
        if (['real', 'int', 'longint'].includes(p.kind)) {
            const [low, high] = p.range.map(v => display(p, v));
            meta.push(['1.7976931348623157e308', '9223372036854775807'].includes(high)
                ? 'Minimum ' + low : low + ' … ' + high);
        }
        if (Object.hasOwn(baseline, name)) meta.push('Preset ' + display(p, baseline[name]));
        info.append(element('div', meta.join('  ·  '), 'sp-meta'));
        const control = element('div', undefined, 'sp-control');
        const choice = ['bool', 'char', 'choice'].includes(p.kind);
        const input = element(choice ? 'select' : 'input');
        input.id = title.htmlFor;
        input.setAttribute('aria-label', name);
        if (choice) for (const value of p.range) input.add(new Option(value, value));
        const initial = overrides.get(name) ?? baseline[name] ?? p.value;
        input.value = p.kind === 'real' ? display(p, initial) : initial;
        const reset = element('button', '↶');
        reset.title = 'Reset ' + name + (Object.hasOwn(baseline, name) ? ' to preset' : ' to default');
        reset.setAttribute('aria-label', reset.title);
        const error = element('div', '', 'sp-error');
        const choices = [];
        if (selected === 'limits' && shortcuts[name]) {
            const bar = element('div', undefined, 'sp-shortcuts');
            for (const [title, value] of Object.entries(shortcuts[name])) {
                const button = element('button', title);
                button.value = value;
                button.title = name + ' = ' + value;
                button.onclick = () => {
                    input.value = value;
                    input.dispatchEvent(new Event('input'));
                };
                bar.append(button);
                choices.push(button);
            }
            info.append(bar);
        }
        function mark() {
            for (const button of choices) {
                button.setAttribute('aria-pressed', input.value !== '' && Number(button.value) === Number(input.value));
            }
            reset.disabled = !overrides.has(name);
            node.classList.toggle('sp-edited', overrides.has(name) || Object.hasOwn(baseline, name));
        }
        if (!choice) input.onfocus = () => input.select();
        input.oninput = () => {
            const value = input.value;
            error.textContent = validate(p, value);
            input.setAttribute('aria-invalid', !!error.textContent);
            edit(name, value);
            mark();
        };
        reset.onclick = () => {
            edit(name, undefined);
            if (selected === 'Modified' && !search.value && !Object.hasOwn(baseline, name)) {
                node.remove();
                matching = matching.filter(k => k !== name);
                limit--;
                $('count').textContent = resultCount();
                if (!matching.length) render();
            } else node.replaceWith(row(name));
        };
        mark();
        control.append(input, reset, error);
        node.append(info, control);
        return node;
    }

    function choose(key) {
        selected = key;
        search.value = '';
        const plugins = $('plugin');
        plugins.replaceChildren(new Option('All plugins', ''));
        if (!['Common', 'All parameters', 'Modified'].includes(key)) {
            const prefixes = new Set(categories.get(key).filter(k => k.split('/').length > 2)
                .map(k => k.split('/')[1]));
            for (const prefix of prefixes) plugins.add(new Option(prefix, prefix));
        }
        plugins.hidden = plugins.options.length < 3;
        render();
    }
    function resultCount() {
        return matching.length.toLocaleString() + (matching.length === 1 ? ' result' : ' results');
    }
    function render() {
        const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
        const key = terms.length && selected === 'Common' ? 'All parameters' : selected;
        search.placeholder = ['Common', 'All parameters'].includes(key)
            ? 'Search all names and descriptions' : 'Search within ' + key;
        for (const btn of $('nav').children) btn.setAttribute('aria-pressed', btn.dataset.key === key);
        $('category').value = key;
        const plugin = $('plugin').value;
        const names = plugin ? categories.get(key).filter(k => k.startsWith(key + '/' + plugin + '/')) : categories.get(key);
        matching = terms.length ? names.filter(name => {
            const text = name.toLowerCase() + ' ' + catalog[name].description.toLowerCase();
            return terms.every(t => text.includes(t));
        }).sort((a,b) => Number(b.startsWith(terms[0])) - Number(a.startsWith(terms[0]))) : names;
        $('count').textContent = resultCount();
        rows.replaceChildren();
        rows.scrollTop = 0;
        limit = 0;
        if (!matching.length) rows.append(element('p', terms.length ? 'No matching parameters. Try a shorter search.' : 'No settings changed.', 'sp-empty'));
        more();
    }
    function more() {
        const next = Math.min(matching.length, limit + 60);
        for (; limit < next; limit++) rows.append(row(matching[limit]));
    }
    rows.onscroll = () => {
        if (rows.scrollHeight - rows.scrollTop - rows.clientHeight < 250) more();
    };
    function explore() {
        try {
            parse();
            mode(false);
            render();
        } catch (e) {
            mode(true);
            status(e.message, true);
        }
    }
    dialog.addEventListener('keydown', e => e.stopPropagation());
    dialog.onclose = () => {
        if (parameterLinks.has(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    };
    $('import').onclick = () => $('file').click();
    $('file').onchange = async () => {
        const file = $('file').files[0];
        if (!file) return;
        $('file').value = '';
        try {
            source.value = await file.text();
            status('Loaded ' + file.name + ' · Save to apply');
        } catch (e) { status(e.message, true); }
    };
    $('export').onclick = () => {
        const download = element('a');
        download.href = URL.createObjectURL(new Blob([source.value.trimEnd() + '\n'], {type: 'text/plain'}));
        download.download = 'mipviz' + suffix;
        download.click();
        setTimeout(() => URL.revokeObjectURL(download.href), 1000);
    };
    $('explore').onclick = explore;
    $('text').onclick = () => { mode(true); status(''); };
    $('clear').onclick = () => {
        source.value = '';
        selected = 'Common';
        $('plugin').hidden = true;
        $('plugin').replaceChildren();
        search.value = '';
        explore();
    };
    $('changes').onclick = () => choose('Modified');
    $('plugin').onchange = render;
    $('category').onchange = e => choose(e.target.value);
    search.oninput = render;
    for (const btn of dialog.querySelectorAll('.sp-close')) btn.onclick = () => dialog.close();
    $('save').onclick = () => {
        try {
            parse();
            if (source.value.trim()) API.solverParameters(solver, source.value + '\n');
            if (!saveSolverParams(solver, source.value)) throw new Error('Could not save settings in this browser.');
            updateSolverSettingsIndicator();
            dialog.close();
        } catch (e) {
            mode(true);
            status(e.message, true);
        }
    };
    return async function open(engine) {
        solver = engine;
        highs = solver === 'highs';
        suffix = highs ? '.options' : '.set';
        const title = highs ? 'HiGHS' : 'SCIP';
        $('title').textContent = title + ' parameters';
        $('docs').href = highs ? 'https://ergo-code.github.io/HiGHS/dev/options/definitions/' :
            'https://www.scipopt.org/doc/html/PARAMETERS.php';
        $('text').textContent = suffix + ' text';
        $('import').textContent = 'Open ' + suffix;
        $('export').textContent = 'Download ' + suffix;
        $('file').accept = suffix + ',.txt';
        $('help').textContent = highs ? 'Enter one HiGHS option per line. Use # for comments.' :
            'SCIP reads emphasis settings first, then individual overrides.';
        source.setAttribute('aria-label', title + ' settings text');
        source.placeholder = highs ? 'presolve = off\ntime_limit = 60' : 'emphasis: feasibility\nlimits/time = 60';
        selected = location.hash === '#parameters=limits' ? 'limits' : 'Common';
        $('plugin').hidden = true;
        $('plugin').replaceChildren();
        search.value = '';
        source.value = loadSolverParams(solver);
        $('save').disabled = true;
        dialog.showModal();
        $('nav').scrollTop = 0;
        try {
            await API.ensureReady();
            setup();
            $('save').disabled = false;
            explore();
        } catch (e) {
            mode(true);
            status(e.message, true);
        }
    };
})();
