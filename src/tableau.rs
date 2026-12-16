//! Inspect a simplex basis of the displayed linear relaxation. Row activities
//! are kept explicitly: B^-1 A x = B^-1 s, s in [lhs, rhs].
use crate::model::{ModelResponse, VarType};
use scip_sys::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::ffi::{CStr, CString};
use std::ptr::null_mut;

#[derive(Deserialize)]
pub struct Request {
    pub model: ModelResponse,
    pub row: Option<usize>,
    #[serde(default)]
    pub all_rows: bool,
    #[serde(default)]
    pub fractional_only: bool,
}

fn check(code: SCIP_RETCODE) -> Result<(), String> {
    if code == SCIP_Retcode_SCIP_OKAY {
        Ok(())
    } else {
        Err(format!("SCIP tableau API failed (code {code})"))
    }
}
fn finite(x: f64, inf: f64) -> Option<f64> {
    (x.is_finite() && x.abs() < inf).then_some(x)
}
fn status(s: SCIP_BASESTAT) -> &'static str {
    match s {
        0 => "lower",
        1 => "basic",
        2 => "upper",
        _ => "zero",
    }
}
struct Capture<'a> {
    request: &'a Request,
    result: Option<Result<Value, String>>,
}

unsafe extern "C" fn capture(
    scip: *mut SCIP,
    _: *mut SCIP_EVENTHDLR,
    _: *mut SCIP_EVENT,
    data: *mut SCIP_EVENTDATA,
) -> SCIP_RETCODE {
    unsafe {
        let context = &mut *(data as *mut Capture<'_>);
        if context.result.is_none() {
            context.result = Some(if context.request.all_rows {
                (|| {
                    let first = snapshot(scip, context.request, None)?;
                    let mut aggregates = Vec::new();
                    for basic in first["basics"].as_array().unwrap() {
                        if context.request.fractional_only && basic["fractional"] != true {
                            continue;
                        }
                        let i = basic["row"].as_u64().unwrap() as usize;
                        let row = snapshot(scip, context.request, Some(i))?;
                        aggregates.push(json!({"selected":i,"fractional":basic["fractional"],"aggregate":row["aggregate"],"sources":row["sources"]}));
                    }
                    Ok(json!({"rows":aggregates}))
                })()
            } else {
                snapshot(scip, context.request, None)
            });
            SCIPinterruptSolve(scip);
        }
        SCIP_Retcode_SCIP_OKAY
    }
}

unsafe fn snapshot(
    scip: *mut SCIP,
    request: &Request,
    row: Option<usize>,
) -> Result<Value, String> {
    unsafe {
        if SCIPgetLPSolstat(scip) != SCIP_LPSolStat_SCIP_LPSOLSTAT_OPTIMAL
            || SCIPisLPSolBasic(scip) == 0
        {
            return Err(
                "The relaxation has no optimal simplex basis (it may be infeasible or unbounded)."
                    .into(),
            );
        }
        let model = &request.model;
        let inf = SCIPinfinity(scip);
        let nr = SCIPgetNLPRows(scip) as usize;
        let nc = SCIPgetNLPCols(scip) as usize;
        if nr == 0 {
            return Err("This relaxation has no LP rows to inspect.".into());
        }
        let rows = std::slice::from_raw_parts(SCIPgetLPRows(scip), nr);
        let cols = if nc == 0 {
            &[][..]
        } else {
            std::slice::from_raw_parts(SCIPgetLPCols(scip), nc)
        };
        // Internal names encode viewer indices, independently of SCIP's ordering.
        let index = |p: *const std::os::raw::c_char, prefix: &str| -> Result<usize, String> {
            CStr::from_ptr(p).to_string_lossy().trim_start_matches("t_")
                .strip_prefix(prefix).and_then(|s| s.parse().ok())
                .ok_or_else(|| format!("Could not map LP entry '{}' (expected {prefix}<index>) to the displayed model.", CStr::from_ptr(p).to_string_lossy()))
        };
        let ci: Vec<usize> = cols
            .iter()
            .map(|&c| index(SCIPvarGetName(SCIPcolGetVar(c)), "v"))
            .collect::<Result<_, _>>()?;
        let ri: Vec<usize> = rows
            .iter()
            .map(|&r| {
                let cons = SCIProwGetOriginCons(r);
                if cons.is_null() {
                    return Err("An LP row has no displayed constraint source.".into());
                }
                index(SCIPconsGetName(cons), "r")
            })
            .collect::<Result<_, _>>()?;
        let mut basis = vec![0; nr];
        check(SCIPgetLPBasisInd(scip, basis.as_mut_ptr()))?;
        let mut values = vec![0.; model.variables.len()];
        let originals = std::slice::from_raw_parts(SCIPgetOrigVars(scip), model.variables.len());
        for &var in originals {
            values[index(SCIPvarGetName(var), "v")?] = SCIPgetSolVal(scip, null_mut(), var);
        }
        let basics: Vec<Value> = basis.iter().enumerate().map(|(i, &b)| {
            if b >= 0 {
                let vi = ci[b as usize];
                let v = &model.variables[vi];
                let value = values[vi];
                json!({"row":i,"kind":"variable","index":vi,"name":v.name,
                    "value":value,"fractional":v.var_type != VarType::Continuous && SCIPisFeasIntegral(scip, value) == 0,
                    "fraction":value-value.floor(),"var_type":v.var_type})
            } else {
                let r = (-b-1) as usize;
                json!({"row":i,"kind":"activity","index":ri[r],"name":model.constraints[ri[r]].name,
                    "value":SCIPgetRowLPActivity(scip,rows[r])-SCIProwGetConstant(rows[r]),"fractional":false})
            }
        }).collect();
        let selected = row.or(request.row).unwrap_or_else(|| {
            basics
                .iter()
                .position(|v| v["fractional"] == true)
                .unwrap_or(0)
        });
        if selected >= nr {
            return Err("Tableau row index is out of range.".into());
        }
        let mut binv = vec![0.; nr];
        let mut binva = vec![0.; nc];
        check(SCIPgetLPBInvRow(
            scip,
            selected as i32,
            binv.as_mut_ptr(),
            null_mut(),
            null_mut(),
        ))?;
        check(SCIPgetLPBInvARow(
            scip,
            selected as i32,
            binv.as_mut_ptr(),
            binva.as_mut_ptr(),
            null_mut(),
            null_mut(),
        ))?;
        let objective_scale = SCIPgetObjsense(scip) as f64 * SCIPgetTransObjscale(scip);
        let column_data = |j: usize, a: f64| {
            let vi = ci[j]; let v = &model.variables[vi];
            json!({"index":vi,"name":v.name,"coeff":a,"value":values[vi],
                "reduced_cost":SCIPgetColRedcost(scip, cols[j]) * objective_scale,
                "status":status(SCIPcolGetBasisStatus(cols[j])),"lower":v.lower,"upper":v.upper,"var_type":v.var_type})
        };
        let coefficients: Vec<Value> = binva.iter().enumerate().filter(|(_,a)| **a != 0.)
            .map(|(j,&a)| column_data(j, a)).collect();
        let nonbasic_variables: Vec<Value> = cols.iter().enumerate()
            .filter(|(_, col)| SCIPcolGetBasisStatus(**col) != SCIP_BaseStat_SCIP_BASESTAT_BASIC)
            .map(|(j, _)| column_data(j, binva[j])).collect();
        let mut lower = 0.;
        let mut upper = 0.;
        let mut expanded = vec![0.; model.variables.len()];
        let sources: Vec<Value> = binv
            .iter()
            .enumerate()
            .filter(|(_, a)| **a != 0.)
            .map(|(j, &a)| -> Result<Value, String> {
                let r = rows[j];
                let constant = SCIProwGetConstant(r);
                let lo = finite(SCIProwGetLhs(r) - constant, inf);
                let up = finite(SCIProwGetRhs(r) - constant, inf);
                let (l, u) = (lo.unwrap_or(f64::NEG_INFINITY), up.unwrap_or(f64::INFINITY));
                lower += a * if a > 0. { l } else { u };
                upper += a * if a > 0. { u } else { l };
                // Expand actual LP rows, rather than assuming SCIP left their scaling unchanged.
                let nnz = SCIProwGetNNonz(r) as usize;
                let mut actual = vec![0.; model.variables.len()];
                if nnz > 0 {
                    let rcols = std::slice::from_raw_parts(SCIProwGetCols(r), nnz);
                    let rvals = std::slice::from_raw_parts(SCIProwGetVals(r), nnz);
                    for k in 0..nnz {
                        let vi = index(SCIPvarGetName(SCIPcolGetVar(rcols[k])), "v")?;
                        expanded[vi] += a * rvals[k];
                        actual[vi] += rvals[k];
                    }
                }
                let original = &model.constraints[ri[j]];
                let mut original_coeffs = vec![0.; model.variables.len()];
                for t in &original.terms {
                    original_coeffs[t.var_index] += t.coeff;
                }
                let factor = original_coeffs
                    .iter()
                    .position(|v| *v != 0.)
                    .map(|i| actual[i] / original_coeffs[i]);
                // Only merge with a displayed source when the complete scaled row
                // matches exactly. Otherwise retain the actual LP row separately.
                let model_scale = factor.filter(|f| {
                    *f != 0.
                        && actual
                            .iter()
                            .zip(&original_coeffs)
                            .all(|(a, b)| *a == f * b)
                        && lo
                            == (if *f > 0. {
                                original.lower
                            } else {
                                original.upper
                            })
                            .map(|b| f * b)
                        && up
                            == (if *f > 0. {
                                original.upper
                            } else {
                                original.lower
                            })
                            .map(|b| f * b)
                });
                let actual_terms: Vec<Value> = actual
                    .iter()
                    .enumerate()
                    .filter(|(_, v)| **v != 0.)
                    .map(|(i, &v)| {
                        let var = &model.variables[i];
                        json!({"var_index":i,"var_name":var.name,"var_type":var.var_type,"coeff":v})
                    })
                    .collect();
                Ok(
                    json!({"index":ri[j],"name":original.name,"coeff":a,"model_scale":model_scale,
                "aggregation_row":{"name":original.name,"terms":actual_terms,"lower":lo,"upper":up},
                "lower":lo,"upper":up,"value":SCIPgetRowLPActivity(scip,r)-constant,
                "status":status(SCIProwGetBasisStatus(r))}),
                )
            })
            .collect::<Result<_, _>>()?;
        let terms: Vec<Value> = expanded
            .iter()
            .enumerate()
            .filter(|(_, a)| **a != 0.)
            .map(|(vi, &a)| {
                let v = &model.variables[vi];
                json!({"var_index":vi,"var_name":v.name,"var_type":v.var_type,"coeff":a})
            })
            .collect();
        let objective: f64 = model
            .variables
            .iter()
            .zip(&values)
            .map(|(v, x)| v.obj * x)
            .sum::<f64>()
            + model.obj_offset;
        Ok(
            json!({"basics":basics,"selected":selected,"coefficients":coefficients,"sources":sources,"nonbasic_variables":nonbasic_variables,
            "aggregate":{"name":format!("Tableau: {}", basics[selected]["name"].as_str().unwrap_or("row")),
                "terms":terms,"lower":finite(lower,inf),"upper":finite(upper,inf)},
            "solution":{"status":"Optimal","objective_value":objective,"col_values":values}}),
        )
    }
}

pub fn explore(request: Request) -> Result<Value, String> {
    // Validate before entering the C API.
    let m = &request.model;
    if m.variables.is_empty() {
        return Err("The model has no variables.".into());
    }
    if m.constraints
        .iter()
        .flat_map(|r| &r.terms)
        .any(|t| t.var_index >= m.variables.len())
    {
        return Err("Invalid variable index in displayed model.".into());
    }
    unsafe {
        let mut scip = null_mut();
        check(SCIPcreate(&mut scip))?;
        let result = (|| -> Result<Value, String> {
            check(SCIPincludeDefaultPlugins(scip))?;
            SCIPsetMessagehdlrQuiet(scip, 1);
            check(SCIPcreateProbBasic(scip, c"tableau".as_ptr()))?;
            check(SCIPsetObjsense(
                scip,
                if m.obj_sense == "maximize" {
                    SCIP_Objsense_SCIP_OBJSENSE_MAXIMIZE
                } else {
                    SCIP_Objsense_SCIP_OBJSENSE_MINIMIZE
                },
            ))?;
            let inf = SCIPinfinity(scip);
            let mut vars = Vec::new();
            for (i, v) in m.variables.iter().enumerate() {
                let mut var = null_mut();
                let name = CString::new(format!("v{i}")).unwrap();
                check(SCIPcreateVarBasic(
                    scip,
                    &mut var,
                    name.as_ptr(),
                    v.lower.unwrap_or(-inf),
                    v.upper.unwrap_or(inf),
                    v.obj,
                    SCIP_Vartype_SCIP_VARTYPE_CONTINUOUS,
                ))?;
                let added = SCIPaddVar(scip, var);
                vars.push(var);
                SCIPreleaseVar(scip, &mut var);
                check(added)?;
            }
            for (i, r) in m.constraints.iter().enumerate() {
                let mut rvars: Vec<_> = r.terms.iter().map(|t| vars[t.var_index]).collect();
                let mut vals: Vec<_> = r.terms.iter().map(|t| t.coeff).collect();
                let mut cons = null_mut();
                let name = CString::new(format!("r{i}")).unwrap();
                check(SCIPcreateConsBasicLinear(
                    scip,
                    &mut cons,
                    name.as_ptr(),
                    vals.len() as i32,
                    rvars.as_mut_ptr(),
                    vals.as_mut_ptr(),
                    r.lower.unwrap_or(-inf),
                    r.upper.unwrap_or(inf),
                ))?;
                let added = SCIPaddCons(scip, cons);
                SCIPreleaseCons(scip, &mut cons);
                check(added)?;
            }
            check(SCIPsetPresolving(
                scip,
                SCIP_ParamSetting_SCIP_PARAMSETTING_OFF,
                1,
            ))?;
            check(SCIPsetHeuristics(
                scip,
                SCIP_ParamSetting_SCIP_PARAMSETTING_OFF,
                1,
            ))?;
            check(SCIPsetSeparating(
                scip,
                SCIP_ParamSetting_SCIP_PARAMSETTING_OFF,
                1,
            ))?;
            check(SCIPsetIntParam(scip, c"misc/usesymmetry".as_ptr(), 0))?;
            check(SCIPsetIntParam(
                scip,
                c"propagating/maxroundsroot".as_ptr(),
                0,
            ))?;
            check(SCIPsetIntParam(scip, c"propagating/maxrounds".as_ptr(), 0))?;
            check(SCIPsetIntParam(scip, c"lp/solvefreq".as_ptr(), 1))?;
            check(SCIPsetRealParam(scip, c"limits/time".as_ptr(), 60.))?;
            let mut handler = null_mut();
            check(SCIPincludeEventhdlrBasic(
                scip,
                &mut handler,
                c"tableau".as_ptr(),
                c"capture simplex basis".as_ptr(),
                Some(capture),
                null_mut(),
            ))?;
            check(SCIPtransformProb(scip))?;
            let mut context = Capture {
                request: &request,
                result: None,
            };
            check(SCIPcatchEvent(
                scip,
                0x000800000,
                handler,
                &mut context as *mut _ as *mut SCIP_EVENTDATA,
                null_mut(),
            ))?;
            let solved = SCIPsolve(scip);
            // Detach stack-backed callback data before freeing SCIP.
            SCIPdropEvent(
                scip,
                0x000800000,
                handler,
                &mut context as *mut _ as *mut SCIP_EVENTDATA,
                -1,
            );
            check(solved)?;
            context.result.unwrap_or_else(||Err("No simplex tableau was produced (the LP may be trivial, infeasible, unbounded, or timed out).".into()))
        })();
        SCIPfree(&mut scip);
        result
    }
}
