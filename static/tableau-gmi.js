/* Pure numerical GMI construction; tableau identities use bounded row activities. */
(function(root) {
    'use strict';
    const integerType = t => t === 'integer' || t === 'binary';
    const integerActivity = row => row.terms.every(t => integerType(t.var_type) && Number.isSafeInteger(t.coeff));
    const add = (map, key, value) => map.set(key, (map.get(key) || 0) + value);
    function signature(r) {
        return JSON.stringify([r.basics, r.solution.col_values, r.solution.objective_value]);
    }
    function compute(entries, strengthen = true) {
        if (!entries.length) throw Error('Add at least one tableau row.');
        const first = entries[0].result, basis = signature(first);
        let beta = 0;
        const rays = new Map(), directions = new Map(), contributions = new Map(), basicTerms = [];
        for (const {result:r, weight:w} of entries) {
            if (!Number.isSafeInteger(w)) throw Error('Row weights must be integers within the safe numerical range.');
            if (!w) continue;
            if (signature(r) !== basis) throw Error('Rows come from different LP bases. Recompute the tableau and add them again.');
            const b = r.basics[r.selected];
            const source = b.kind === 'activity' && r.sources.find(t => t.index === b.index);
            if (b.kind === 'variable' ? !integerType(b.var_type) : !source || !integerActivity(source.aggregation_row))
                throw Error('Each selected basic expression must be integer-valued. This row is continuous or its activity integrality is unproven.');
            beta += w * b.value;
            basicTerms.push({name:b.kind === 'activity' ? 'activity(' + b.name + ')' : b.name, weight:w});
            const pivot = b.kind === 'variable' ? r.coefficients.find(t => t.index === b.index) : source;
            const divisor = pivot && pivot.coeff * (b.kind === 'variable' ? 1 : -1);
            if (!divisor || !Number.isFinite(divisor)) throw Error('Missing or invalid basic pivot.');
            for (const [terms, activity] of [[r.coefficients,false],[r.sources,true]]) {
                for (const t of terms) {
                    if (t.status === 'basic') continue;
                    if (t.lower != null && t.upper != null && t.lower === t.upper) continue;
                    const key = (activity ? 'r:' : 'v:') + t.index;
                    const sign = t.status === 'upper' ? -1 : 1;
                    const descriptor = {key,term:t,activity,sign};
                    if (rays.has(key)) {
                        const old=rays.get(key).term;
                        if (old.status!==t.status || old.value!==t.value || old.lower!==t.lower || old.upper!==t.upper
                            || (activity && JSON.stringify(old.aggregation_row)!==JSON.stringify(t.aggregation_row)))
                            throw Error('Rows have inconsistent nonbasic bounds or activities. Recompute the tableau.');
                    }
                    rays.set(key,descriptor);
                    const component=w * (activity ? t.coeff : -t.coeff) / divisor * sign;
                    add(directions,key,component);
                    if (!contributions.has(key)) contributions.set(key,[]);
                    contributions.get(key).push(component);
                }
            }
        }
        if (!basicTerms.length) throw Error('Use at least one nonzero row weight.');
        if (!Number.isFinite(beta)) throw Error('The aggregate value is not finite.');
        const f=beta-Math.floor(beta);
        if (f<1e-7 || 1-f<1e-7) throw Error('The aggregate LP value is integral or too close to an integer. Change the weights.');
        const alpha=new Map(), details=[];
        let rhs=1;
        for (const [key, ray] of rays) {
            const {term:t,activity,sign}=ray, d=directions.get(key);
            if (!Number.isFinite(d)) throw Error('Nonfinite tableau direction.');
            if (d===0) {
                details.push({name:activity?'activity('+t.name+')':t.name,direction:0,raw:0,coefficient:0,integerDeviation:false,activeBound:t.status==='upper'?t.upper:t.lower,orientation:t.status,contributions:contributions.get(key),cancelled:true});
                continue;
            }
            if (!['lower','upper'].includes(t.status)) throw Error('A free nonbasic direction remains. Choose weights that cancel it.');
            const bound=t.status==='upper' ? t.upper : t.lower;
            if (bound==null || !Number.isFinite(bound) || Math.abs(t.value-bound)>1e-7*(1+Math.abs(bound)))
                throw Error('A nonbasic variable is not at a finite active bound.');
            const integral=(activity ? integerActivity(t.aggregation_row) : integerType(t.var_type)) && Number.isSafeInteger(bound);
            const raw=Math.max(d/(1-f),-d/f);
            const fraction=d-Math.floor(d);
            const gamma=strengthen && integral ? Math.min(fraction/(1-f),(1-fraction)/f) : raw;
            rhs+=gamma*sign*bound;
            if (activity) for (const term of t.aggregation_row.terms) add(alpha,term.var_index,gamma*sign*term.coeff);
            else add(alpha,t.index,gamma*sign);
            details.push({name:activity?'activity('+t.name+')':t.name, direction:d,raw,coefficient:gamma,integerDeviation:integral,activeBound:bound,orientation:sign===1?'lower':'upper',contributions:contributions.get(key),cancelled:false});
        }
        const terms=Array.from(alpha,([var_index,coeff])=>({var_index,coeff})).filter(t=>t.coeff!==0).sort((a,b)=>a.var_index-b.var_index);
        const activity=terms.reduce((s,t)=>s+t.coeff*first.solution.col_values[t.var_index],0);
        if (![rhs,activity,...terms.map(t=>t.coeff)].every(Number.isFinite)) throw Error('Cut coefficients overflowed. Try smaller weights.');
        const violation=rhs-activity;
        // Catch sign, basis and bound conversion errors; no silent coefficient dropping.
        if (Math.abs(violation-1)>1e-5*(1+Math.abs(rhs)+Math.abs(activity))) throw Error('The projected cut failed its tableau-apex check.');
        return {terms,lower:rhs,upper:null,beta,fraction:f,violation,details,basicTerms,strengthened:strengthen};
    }
    const api={compute,signature};
    if (typeof module!=='undefined' && module.exports) module.exports=api;
    else root.TableauGmi=api;
})(typeof globalThis!=='undefined'?globalThis:this);
