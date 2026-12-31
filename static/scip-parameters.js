// The solve worker still receives a normal .set file. Keep comments and
// untouched assignments when switching between the two views.
const openScipParameters = (() => {
    const $ = id => document.getElementById('sp-' + id);
    const dialog = document.getElementById('scip-params');
    const source = $('source'), search = $('search'), rows = $('rows');
    const common = ['limits/time', 'limits/gap', 'limits/nodes', 'limits/solutions',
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
    function setup() {
        catalog = API.scipParameters();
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
        const all = Object.keys(catalog);
        categories.set('Common', common.filter(k => catalog[k]));
        categories.set('limits', []);
        categories.set('Modified', []);
        categories.set('All parameters', all);
        for (const name of all) {
            const group = name.split('/')[0];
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
        if (param.kind === 'string') return /["\r\n\0]/.test(value) ? 'Use text without double quotes or line breaks.' : '';
        if (param.kind === 'bool' || param.kind === 'char') {
            return param.range.includes(value) ? '' : 'Choose ' + param.range.join(' or ') + '.';
        }
        const real = param.kind === 'real';
        if (real ? !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) : !/^[+-]?\d+$/.test(value)) {
            return real ? 'Enter a number.' : 'Enter an integer.';
        }
        const cast = real ? Number : BigInt;
        const x = cast(value);
        return x < cast(param.range[0]) || x > cast(param.range[1]) ? 'Outside the allowed range.' : '';
    }

    function parse() {
        for (const input of selectors.values()) input.value = '';
        overrides = new Map();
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
        baseline = header.length ? API.scipParameters(header.join('\n') + '\n') : {};
        const active = $('global').value;
        const [title, description] = emphasis[active];
        for (const group of groups.slice(1)) {
            selectors.get(group).options[0].text = 'Follow ' + title;
        }
        $('summary').textContent = description;
        updateCount();
    }

    function updateCount() {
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
                const encoded = catalog[name].kind === 'string' ? '"' + value + '"' : value;
                line.text = name + ' = ' + encoded + line.fix + (line.comment ? ' ' + line.comment : '');
            }
        }
        source.value = lines.map(l => l.text).filter(s => s !== undefined).join('\n').trim();
        updateCount();
    }
    function display(param, value) {
        if (param.kind === 'real') {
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
        info.append(title, element('p', p.description));
        const meta = [p.kind, 'Default ' + display(p, p.value)];
        if (['real', 'int', 'longint'].includes(p.kind)) {
            const [low, high] = p.range.map(v => display(p, v));
            meta.push(['1.7976931348623157e308', '9223372036854775807'].includes(high)
                ? 'Minimum ' + low : low + ' … ' + high);
        }
        if (Object.hasOwn(baseline, name)) meta.push('Preset ' + display(p, baseline[name]));
        info.append(element('div', meta.join('  ·  '), 'sp-meta'));
        const control = element('div', undefined, 'sp-control');
        const choice = ['bool', 'char'].includes(p.kind);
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
            const text = name + ' ' + catalog[name].description.toLowerCase();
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
        if (['#parameters', '#parameters=limits'].includes(location.hash)) history.replaceState(null, '', location.pathname + location.search);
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
        download.download = 'mipviz.set';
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
            if (source.value.trim()) API.scipParameters(source.value + '\n');
            if (!saveSolverParams('scip', source.value)) throw new Error('Could not save settings in this browser.');
            updateSolverSettingsIndicator();
            dialog.close();
        } catch (e) {
            mode(true);
            status(e.message, true);
        }
    };
    return async function open() {
        selected = location.hash === '#parameters=limits' ? 'limits' : 'Common';
        $('plugin').hidden = true;
        $('plugin').replaceChildren();
        search.value = '';
        source.value = loadSolverParams('scip');
        $('save').disabled = true;
        dialog.showModal();
        $('nav').scrollTop = 0;
        try {
            await API.ensureReady();
            if (!catalog) setup();
            $('save').disabled = false;
            explore();
        } catch (e) {
            mode(true);
            status(e.message, true);
        }
    };
})();
