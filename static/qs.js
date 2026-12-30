// Zimpl / BiqMac sparse QUBO: minimize offset + x'Qx for binary x.
// Each upper-triangular entry appears once. Keep the original file for
// download and recents, and send the same generated LP to all SCIP calls.
async function qsToLp(file) {
    const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    let lineNo = 0;
    function invalid(reason) {
        throw new Error('Invalid QS at line ' + lineNo + ': ' + reason);
    }
    function coefficient(text) {
        const value = Number(text);
        if (!number.test(text) || !Number.isFinite(value)) invalid('expected a finite coefficient');
        return value;
    }
    const signed = value => (value < 0 ? '- ' : '+ ') + Math.abs(value);
    const products = [];
    const seen = new Set();
    let offset = null, size, count, diagonal;
    for (const raw of (await file.text()).split('\n')) {
        lineNo++;
        const line = raw.trim();
        if (!line) continue;
        if (/^(?:#|c(?:\s|$))/.test(line)) {
            const match = line.match(/^[#c]\s*ObjectiveOffset\b(.*)$/i);
            if (match) {
                if (offset !== null) invalid('duplicate objective offset');
                offset = coefficient(match[1].trim());
            }
            continue;
        }
        const fields = line.split(/\s+/);
        if (!diagonal) {
            if (fields[0] === 'p') fields.shift();
            if (fields.length !== 2 || !fields.every(x => /^\d+$/.test(x))) {
                invalid('expected variable and entry counts');
            }
            [size, count] = fields.map(Number);
            if (size < 1 || size > 1000000 || count > size * (size + 1) / 2) {
                invalid('expected 1–1,000,000 variables and a valid triangular entry count');
            }
            diagonal = new Float64Array(size);
            continue;
        }
        if (fields.length !== 3 || !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1])) {
            invalid('expected row, column and coefficient');
        }
        const i = Number(fields[0]), j = Number(fields[1]);
        if (i < 1 || j < i || j > size) invalid('expected 1 ≤ row ≤ column ≤ ' + size);
        const key = (i - 1) * size + j;
        if (seen.has(key)) invalid('duplicate entry ' + i + ', ' + j);
        seen.add(key);
        if (seen.size > count) invalid('more entries than declared');
        const q = coefficient(fields[2]);
        if (i === j) diagonal[i - 1] = q; // x_i² = x_i
        else if (q !== 0) {
            // x'Qx counts both Qij and Qji. LP divides the bracket by two.
            if (!Number.isFinite(4 * q)) invalid('quadratic coefficient overflow');
            products.push(signed(4 * q) + ' x' + i + ' * x' + j + '\n');
        }
    }
    if (!diagonal) invalid('missing header');
    if (seen.size !== count) invalid('expected ' + count + ' entries, found ' + seen.size);
    const parts = ['Minimize\n obj:\n'];
    // Mention even isolated columns, in input order.
    diagonal.forEach((value, i) => parts.push(signed(value) + ' x' + (i + 1) + '\n'));
    if (products.length) parts.push('+ [\n', products.join(''), '] / 2\n');
    if (offset) parts.push(signed(offset) + '\n');
    parts.push('Subject To\nBinary\n');
    diagonal.forEach((_, i) => parts.push('x' + (i + 1) + '\n'));
    parts.push('End\n');
    return new File([parts.join('')], file.name.slice(0, -3) + '.lp', { type: 'text/plain' });
}
