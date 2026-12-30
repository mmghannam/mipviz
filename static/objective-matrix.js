// Sparse symmetric Q in xᵀQx + cᵀx + d. Use the same recovered objective as
// the expression view, never the coefficients of an arbitrary constraint.
function quadraticObjective(model) {
    const link = model._objectiveLink;
    if (!link && !model._qs) return null;
    const ids = [];
    const positions = new Map();
    for (let i = 0; i < model.variables.length; i++) {
        if (i === link?.aux) continue;
        positions.set(i, ids.length);
        ids.push(i);
    }
    const n = ids.length;
    if (!n) return null;
    // Monomial keys: 0 is constant, 1..n are linear, higher keys encode
    // unordered variable pairs using one-based indices and stride n+1.
    const stride = n + 1;
    const pair = (a, b) => Math.min(a, b) * stride + Math.max(a, b);
    function add(p, key, value) {
        const sum = (p.get(key) || 0) + value;
        if (sum === 0) p.delete(key);
        else p.set(key, sum);
    }
    function constant(x) {
        return x ? new Map([[0, x]]) : new Map();
    }
    function multiply(a, b) {
        // A compact squared sum can expand to millions of distinct pairs.
        // Leave the expression view usable if that expansion is too large.
        if (a.size * b.size > 2000000) return null;
        const out = new Map();
        for (const [i, x] of a) {
            for (const [j, y] of b) {
                if (i && j && (i > n || j > n)) return null;
                add(out, i && j ? pair(i, j) : i || j, x * y);
            }
        }
        return out;
    }

    let polynomial;
    if (link) {
        const parts = [];
        for (const node of link.nodes) {
            let p;
            if (node.Var !== undefined) {
                // The recovered DAG can retain an unreferenced auxiliary leaf.
                const index = positions.get(node.Var);
                p = index === undefined ? null : new Map([[index + 1, 1]]);
            } else if (node.Value !== undefined) {
                p = constant(node.Value);
            } else if (node.Sum) {
                p = constant(node.Sum.constant);
                for (const [a, child] of node.Sum.terms) {
                    if (!a) continue;
                    if (!parts[child]) return null;
                    for (const [key, value] of parts[child]) add(p, key, a * value);
                }
            } else if (node.Product) {
                p = constant(node.Product.coefficient);
                for (const child of node.Product.factors) {
                    if (!parts[child]) return null;
                    p = multiply(p, parts[child]);
                    if (!p) return null;
                }
            } else if (node.Pow) {
                const { base, exponent } = node.Pow;
                if (!parts[base]) return null;
                if (exponent === 2) p = multiply(parts[base], parts[base]);
                else if (exponent === 1) p = parts[base];
                else if (exponent === 0) p = constant(1);
                if (!p) return null;
            } else return null;
            parts.push(p);
        }
        polynomial = parts.at(-1);
    } else {
        // A QS file can consist entirely of diagonal coefficients.
        polynomial = constant(model.obj_offset);
        ids.forEach((id, i) => add(polynomial, i + 1, model.variables[id].obj));
    }
    if (!polynomial) return null;
    const c = new Map(), entries = new Map();
    let max = 0, nnz = 0;
    for (const [key, value] of polynomial) {
        if (!Number.isFinite(value)) return null;
        if (!key) continue;
        if (key <= n && !model._qs) {
            c.set(key - 1, value);
            continue;
        }
        // QS import linearizes Qii xi² to Qii xi for binary variables.
        const i = key <= n ? key - 1 : Math.floor(key / stride) - 1;
        const j = key <= n ? i : key % stride - 1;
        const q = i === j ? value : value / 2;
        entries.set(i * n + j, q);
        nnz += i === j ? 1 : 2;
        max = Math.max(max, Math.abs(q));
    }
    if (!nnz && !model._qs) return null;
    const get = (i, j) => entries.get(Math.min(i, j) * n + Math.max(i, j)) ?? 0;
    return { n, ids, entries, nnz, max, get, c, offset: polynomial.get(0) ?? 0 };
}

if (typeof module !== 'undefined') module.exports = quadraticObjective;

const objectiveMatrix = (() => {
    if (typeof document === 'undefined') return;
    const el = id => document.getElementById(id);
    const toolbar = el('q-toolbar'), panel = el('q-panel'), canvas = el('q-canvas');
    const ctx = canvas.getContext('2d');
    const layer = document.createElement('canvas');
    let cachedView;
    const padding = 48;
    let model, matrix, span, top, left, row, col, pinned, drag;
    const clamp = (x, hi) => Math.min(hi, Math.max(0, x));
    const label = i => 'x' + matrix.ids[i];
    function variable(i) {
        const name = model.variables[matrix.ids[i]].name;
        return label(i) + (model._qs ? ' (QS index ' + name.slice(1) + ')' : ' (' + name + ')');
    }
    const compact = x => String(Number(x.toPrecision(4)));
    function inspect() {
        const q = matrix.get(row, col);
        el('q-cell').textContent = 'Q[' + label(row) + ', ' + label(col) + ']';
        el('q-value').textContent = String(q);
        el('q-value').dataset.sign = Math.sign(q);
        el('q-term').textContent = row === col
            ? q + ' · ' + label(row) + '²'
            : (2 * q) + ' · ' + label(row) + ' · ' + label(col);
        el('q-row').textContent = variable(row);
        el('q-col').textContent = variable(col);
        el('q-linear').textContent = [row, ...(row === col ? [] : [col])]
            .map(i => 'c[' + label(i) + '] = ' + (matrix.c.get(i) ?? 0)).join('  ·  ');
        el('q-hint').textContent = pinned ? 'Selection pinned · Click to release' : 'Hover to inspect · Click to pin';
    }

    function draw() {
        if (!matrix || panel.hidden || !canvas.clientWidth) return;
        const width = canvas.clientWidth, size = width - padding - 4;
        const dpr = window.devicePixelRatio || 1;
        const pixels = Math.round(width * dpr);
        if (canvas.width !== pixels || canvas.height !== pixels) canvas.width = canvas.height = pixels;
        const light = document.documentElement.classList.contains('light');
        const view = [width, dpr, top, left, span, light].join('/');
        const step = size / span;
        const gap = step >= 8 ? 1 : 0;
        const { n } = matrix;
        // Changing the selected cell only redraws the crosshair.
        if (cachedView !== view) {
            layer.width = layer.height = pixels;
            const base = layer.getContext('2d');
            base.scale(dpr, dpr);
            paintMatrix(base, width, size, step, gap, light);
            cachedView = view;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, pixels, pixels);
        ctx.drawImage(layer, 0, 0);
        ctx.scale(dpr, dpr);
        if (row >= top && row < top + span && col >= left && col < left + span) {
            const x = padding + (col - left) * step, y = padding + (row - top) * step;
            ctx.strokeStyle = getComputedStyle(canvas).getPropertyValue('--text').trim();
            ctx.lineWidth = 1;
            ctx.globalAlpha = 0.45;
            ctx.beginPath();
            ctx.moveTo(padding, y + step / 2);
            ctx.lineTo(padding + size, y + step / 2);
            ctx.moveTo(x + step / 2, padding);
            ctx.lineTo(x + step / 2, padding + size);
            if (step < 38) ctx.stroke();
            ctx.globalAlpha = 1;
            ctx.lineWidth = 2;
            ctx.strokeRect(x, y, Math.max(3, step - gap), Math.max(3, step - gap));
        }
        el('q-zoom-in').disabled = span <= 1;
        el('q-zoom-out').disabled = span === n;
        el('q-reset').textContent = span === n ? 'Fit' : 'Fit · ' + compact(n / span) + '×';
        inspect();
    }
    function paintMatrix(ctx, width, size, step, gap, light) {
        const css = getComputedStyle(canvas);
        const color = key => css.getPropertyValue(key).trim();
        const negative = color('--q-negative'), positive = color('--q-positive');
        const { n, entries, max } = matrix;
        ctx.fillStyle = color('--bg');
        ctx.fillRect(padding, padding, size, size);
        ctx.font = '11px monospace';
        ctx.fillStyle = color('--text-secondary');
        ctx.textBaseline = 'middle';
        const interval = Math.max(1, Math.ceil(Math.max(42, String(n).length * 8 + 14) / step));
        for (let k = 0; k < span; k += interval) {
            const center = padding + (k + 0.5) * step;
            ctx.textAlign = 'right';
            ctx.fillText(label(top + k), padding - 7, center, padding - 9);
            ctx.textAlign = 'center';
            const x = Math.min(width - 22, Math.max(padding, center));
            ctx.fillText(label(left + k), x, padding - 15, 44);
        }
        function cell(i, j, q) {
            if (i < top || i >= top + span || j < left || j >= left + span) return;
            const x = padding + (j - left) * step, y = padding + (i - top) * step;
            ctx.fillStyle = q < 0 ? negative : positive;
            const intensity = Math.sqrt(Math.abs(q) / max);
            ctx.globalAlpha = 0.26 + 0.74 * intensity;
            ctx.fillRect(x, y, Math.max(1, step - gap), Math.max(1, step - gap));
            ctx.globalAlpha = 1;
            if (step >= 38) {
                ctx.fillStyle = light || intensity > 0.72 ? '#101723' : '#f5f8ff';
                ctx.fillText(compact(q), x + step / 2, y + step / 2, step - 6);
            }
        }
        ctx.textAlign = 'center';
        for (const [key, q] of entries) {
            const i = Math.floor(key / n), j = key % n;
            cell(i, j, q);
            if (i !== j) cell(j, i, q);
        }
    }
    function zoom(next) {
        span = Math.max(1, Math.min(matrix.n, next));
        top = clamp(row - Math.floor(span / 2), matrix.n - span);
        left = clamp(col - Math.floor(span / 2), matrix.n - span);
        draw();
    }
    function select(i, j) {
        row = clamp(i, matrix.n - 1);
        col = clamp(j, matrix.n - 1);
        top = Math.max(row - span + 1, Math.min(top, row));
        left = Math.max(col - span + 1, Math.min(left, col));
        draw();
    }
    function hit(event) {
        const bounds = canvas.getBoundingClientRect();
        const step = (bounds.width - padding - 4) / span;
        const i = Math.floor((event.clientY - bounds.top - padding) / step);
        const j = Math.floor((event.clientX - bounds.left - padding) / step);
        if (i < 0 || j < 0 || i >= span || j >= span) return null;
        return [top + i, left + j];
    }
    canvas.onpointerdown = e => {
        if (!hit(e)) return;
        canvas.setPointerCapture(e.pointerId);
        drag = { x: e.clientX, y: e.clientY, top, left };
    };
    canvas.onpointermove = e => {
        if (drag) {
            const dx = drag.x - e.clientX, dy = drag.y - e.clientY;
            if (Math.abs(dx) + Math.abs(dy) < 5 && !drag.moved) return;
            drag.moved = true;
            const step = (canvas.clientWidth - padding - 4) / span;
            top = clamp(drag.top + Math.round(dy / step), matrix.n - span);
            left = clamp(drag.left + Math.round(dx / step), matrix.n - span);
            draw();
        } else if (!pinned) {
            const pos = hit(e);
            if (pos && (pos[0] !== row || pos[1] !== col)) select(...pos);
        }
    };
    canvas.onpointerup = e => {
        const pos = hit(e);
        if (drag && !drag.moved && pos) {
            pinned = !pinned || row !== pos[0] || col !== pos[1];
            select(...pos);
        }
        drag = null;
    };
    canvas.onpointercancel = () => { drag = null; };
    canvas.onkeydown = e => {
        const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
        if (!Object.hasOwn(moves, e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        pinned = true;
        select(row + moves[e.key][0], col + moves[e.key][1]);
    };
    el('q-zoom-in').onclick = () => zoom(Math.floor(span / 2));
    el('q-zoom-out').onclick = () => zoom(span * 2);
    el('q-reset').onclick = () => zoom(matrix.n);
    function display(active) {
        panel.hidden = !active;
        el('objective').hidden = active;
        el('q-expression').setAttribute('aria-pressed', String(!active));
        el('q-matrix').setAttribute('aria-pressed', String(active));
        if (active) draw();
    }
    el('q-expression').onclick = () => display(false);
    el('q-matrix').onclick = () => display(true);
    new ResizeObserver(draw).observe(canvas);
    new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return function update(next) {
        if (model === next) return;
        cachedView = null;
        model = next;
        matrix = quadraticObjective(model);
        toolbar.hidden = !matrix;
        display(false);
        if (!matrix) return;
        const { n, entries, nnz } = matrix;
        top = left = 0;
        span = n;
        pinned = false;
        drag = null;
        const first = entries.keys().next().value ?? 0;
        row = Math.floor(first / n);
        col = first % n;
        el('q-dim').textContent = n.toLocaleString() + ' × ' + n.toLocaleString() + ' · ' + nnz.toLocaleString() + ' nonzeros';
        el('q-sense').textContent = model.obj_sense === 'maximize' ? 'max' : 'min';
        el('q-offset').textContent = String(matrix.offset);
    };
})();
