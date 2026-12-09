const assert=require('node:assert/strict');
const path=require('node:path');
const root=process.env.MIPVIZ_ROOT || path.resolve(__dirname,'..');
const Gmi=require(path.join(root,'static/tableau-gmi.js'));
const createModule=require(path.join(root,'static/mipviz_wasm.js'));
(async()=>{
 const mod=await createModule({print(){},printErr(){}});
 function inspect(model,row=null){
  const bytes=new TextEncoder().encode(JSON.stringify({model,row}));const p=mod._mipviz_alloc(bytes.length);mod.HEAPU8.set(bytes,p);
  let code;try{code=mod._mipviz_explore_tableau(p,bytes.length);}finally{mod._mipviz_free(p,bytes.length);}
  let r;try{r=JSON.parse(mod.UTF8ToString(mod._mipviz_result_ptr(),mod._mipviz_result_len()));}finally{mod._mipviz_free_result();}
  assert.equal(code,0,JSON.stringify(r));return r;
 }
 const v=(name,obj,lower=0,upper=5,var_type='integer')=>({name,obj,lower,upper,var_type});
 const row=(name,lower,upper,coeffs,vs)=>({name,lower,upper,terms:coeffs.map((coeff,i)=>({var_index:i,var_name:vs[i].name,var_type:vs[i].var_type,coeff})).filter(t=>t.coeff)});
 function model(vs,rows){return {name:'gmi-test',obj_sense:'maximize',obj_offset:0,variables:vs,constraints:rows,stats:{num_vars:vs.length,num_constraints:rows.length,num_nonzeros:rows.reduce((s,r)=>s+r.terms.length,0),num_integer:vs.filter(v=>v.var_type==='integer').length,num_continuous:vs.filter(v=>v.var_type==='continuous').length,num_binary:0}};}
 let checked=0,cuts=0,strengthened=0;
 function validate(m,entries){
  const raw=Gmi.compute(entries,false),cut=Gmi.compute(entries,true);cuts++;
  assert.ok(Math.abs(cut.violation-1)<1e-6);
  for(const d of cut.details){assert.ok(d.coefficient<=d.raw+1e-10);if(d.coefficient<d.raw-1e-7)strengthened++;if(!d.integerDeviation)assert.equal(d.coefficient,d.raw);}
  const xs=[];
  function visit(i){if(i<m.variables.length){const v=m.variables[i];for(let x=v.lower??-3;x<=(v.upper??5)+1e-9;x+=v.var_type==='continuous'?0.5:1){xs[i]=x;visit(i+1);}return;}
   if(m.constraints.some(r=>{const a=r.terms.reduce((s,t)=>s+t.coeff*xs[t.var_index],0);return a<(r.lower??-Infinity)-1e-8||a>(r.upper??Infinity)+1e-8;}))return;
   for(const c of [raw,cut])assert.ok(c.terms.reduce((s,t)=>s+t.coeff*xs[t.var_index],0)>=c.lower-1e-7,JSON.stringify({xs,c}));checked++;
  }visit(0);
  return cut;
 }
 let vs=[v('x',1),v('y',0)];let m=model(vs,[row('capacity',null,3.5,[1,2.7],vs)]);let r=inspect(m);
 validate(m,[{result:r,weight:1}]);
 assert.throws(()=>Gmi.compute([{result:r,weight:0.5}]),/integers/);
 assert.throws(()=>Gmi.compute([{result:r,weight:0}]),/nonzero/);
 assert.throws(()=>Gmi.compute([{result:r,weight:2}]),/integral/);
 const changed=structuredClone(r);changed.solution.col_values[0]+=0.1;
 assert.throws(()=>Gmi.compute([{result:r,weight:1},{result:changed,weight:1}]),/different LP bases/);
 vs=[v('x',1),v('y',1),v('z',0)];m=model(vs,[row('a',null,4,[2,1,1],vs),row('b',null,4,[1,2,-1],vs)]);r=inspect(m);
 const fractional=r.basics.filter(b=>b.fractional).map(b=>inspect(m,b.row));assert.equal(fractional.length,2);
 for(const weights of [[1,2],[2,1],[-1,0]])validate(m,fractional.map((result,i)=>({result,weight:weights[i]})));
 // Upper-bound deviation, nonzero lower bound, negative aggregate, mixed integer/continuous rays.
 vs=[v('x',1,-2,5),v('y',1,1,4)];m=model(vs,[row('upper',null,6.5,[2,1],vs)]);r=inspect(m);validate(m,[{result:r,weight:-1}]);
 vs=[v('x',1),v('y',-0.1,0,5,'continuous')];m=model(vs,[row('mixed',null,3.5,[1,-0.2],vs)]);r=inspect(m);validate(m,[{result:r,weight:1}]);
 const continuous=structuredClone(r);continuous.basics[continuous.selected].var_type='continuous';assert.throws(()=>Gmi.compute([{result:continuous,weight:1}]),/integer-valued/);
 // A free direction is usable only when the aggregation cancels it exactly.
 const basics=[{row:0,index:0,kind:'variable',name:'x',value:0.25,var_type:'integer'},{row:1,index:1,kind:'variable',name:'y',value:0.5,var_type:'integer'}];
 const snapshots=basics.map((b,i)=>({basics,selected:i,solution:{col_values:[0.25,0.5,0],objective_value:0.75},coefficients:[{index:i,name:b.name,coeff:1,value:b.value,status:'basic',lower:0,upper:5,var_type:'integer'},{index:2,name:'z',coeff:i===0?2:-2,value:0,status:'zero',lower:null,upper:null,var_type:'integer'}],sources:[{index:i,name:'row'+i,coeff:1,value:b.value,status:'upper',lower:null,upper:b.value,aggregation_row:{terms:[{var_index:i,var_type:'integer',coeff:1},{var_index:2,var_type:'integer',coeff:i===0?2:-2}]}}]}));
 assert.throws(()=>Gmi.compute([{result:snapshots[0],weight:1}]),/free nonbasic/);
 const cancelled=Gmi.compute(snapshots.map(result=>({result,weight:1})));
 assert.ok(cancelled.details.some(d=>d.cancelled && d.name==='z'));
 assert.ok(!cancelled.terms.some(t=>t.var_index===2));
 assert.ok(cancelled.details.filter(d=>!d.cancelled).every(d=>!d.integerDeviation)); // fractional activity bounds
 assert.ok(strengthened>0);assert.ok(checked>50);
 console.log(`GMI: ${cuts} raw/strengthened cuts, ${checked} feasible samples, ${strengthened} improved integer-ray coefficients; signed aggregates, bounds, mixed rays and invalid inputs passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
