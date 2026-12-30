pub mod model;
mod nonlinear;
mod native_row;
pub mod tableau;

use model::{
    Clique, CliqueEntry, CliqueResponse, CliqueVariable, CliquesImplicationsResponse, Constraint,
    ImplicationEntry, ModelResponse, PresolveReductionItem, ReductionsResponse, Stats,
    SymmetryComponent, SymmetryResponse, Term, VarType, Variable, finite_or_none,
};
use std::ffi::{CStr, CString};
use std::os::raw::c_int;
use std::panic::{AssertUnwindSafe, catch_unwind};

/// Parse `key = value` / `key value` lines from the textarea. `#` starts a
/// comment. Skips blank lines.
fn parse_param_lines(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = match raw.split('#').next() {
            Some(s) => s.trim(),
            None => continue,
        };
        if line.is_empty() {
            continue;
        }
        let (k, v) = if let Some(eq) = line.find('=') {
            (line[..eq].trim(), line[eq + 1..].trim())
        } else if let Some(ws) = line.find(char::is_whitespace) {
            (line[..ws].trim(), line[ws..].trim())
        } else {
            (line, "")
        };
        if k.is_empty() {
            continue;
        }
        out.push((k.to_string(), v.to_string()));
    }
    out
}

/// Apply user-supplied HiGHS options to a `lio_highs::Model`. We don't get
/// direct access to the raw pointer (`HighsOptionValue` is sealed), so we
/// guess a type from the value string and try typed setters in order.
/// `Model::set_option` panics on a wrong-type rejection, so each attempt is
/// wrapped in `catch_unwind`. Returns an error listing any keys all attempts
/// rejected.
fn apply_highs_options(model: &mut lio_highs::Model, text: &str) -> Result<(), String> {
    if text.trim().is_empty() {
        return Ok(());
    }
    // Suppress panic messages from the rejected typed attempts.
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|_| {}));

    enum Typed { Bool(bool), Int(i32), Float(f64), Str }
    let mut failed: Vec<String> = Vec::new();
    for (k, v) in parse_param_lines(text) {
        let lower = v.to_ascii_lowercase();
        let order: Vec<Typed> = if matches!(lower.as_str(), "true" | "false" | "on" | "off" | "yes" | "no") {
            vec![Typed::Bool(matches!(lower.as_str(), "true" | "on" | "yes")), Typed::Str]
        } else if let Ok(n) = v.parse::<i32>() {
            vec![Typed::Int(n), Typed::Float(n as f64), Typed::Str]
        } else if let Ok(f) = v.parse::<f64>() {
            vec![Typed::Float(f), Typed::Str]
        } else {
            vec![Typed::Str]
        };

        let mut ok = false;
        for ty in order {
            let k_clone = k.clone();
            let v_clone = v.clone();
            let result = catch_unwind(AssertUnwindSafe(|| match ty {
                Typed::Bool(b) => model.set_option(k_clone, b),
                Typed::Int(n) => model.set_option(k_clone, n),
                Typed::Float(f) => model.set_option(k_clone, f),
                Typed::Str => model.set_option(k_clone.as_bytes(), v_clone.as_bytes()),
            }));
            if result.is_ok() {
                ok = true;
                break;
            }
        }
        if !ok {
            failed.push(format!("{} = {}", k, v));
        }
    }

    std::panic::set_hook(prev_hook);

    if failed.is_empty() {
        Ok(())
    } else {
        Err(format!("HiGHS rejected parameter(s): {}", failed.join("; ")))
    }
}

fn build_model_response(
    variables: Vec<Variable>,
    constraints: Vec<Constraint>,
    num_nz: usize,
    obj_sense: String,
    obj_offset: f64,
    model_name: String,
) -> ModelResponse {
    let num_binary = variables
        .iter()
        .filter(|v| v.var_type == VarType::Binary)
        .count();
    let num_integer = variables
        .iter()
        .filter(|v| v.var_type == VarType::Integer)
        .count();
    let num_continuous = variables
        .iter()
        .filter(|v| v.var_type == VarType::Continuous)
        .count();

    let stats = Stats {
        num_vars: variables.len(),
        num_constraints: constraints.len(),
        num_nonzeros: num_nz,
        num_continuous,
        num_integer,
        num_binary,
    };

    ModelResponse {
        name: model_name,
        obj_sense,
        obj_offset,
        stats,
        variables,
        constraints,
        parse_time_ms: None,
        presolve: None,
        original_constraint_names: None,
        original_variable_names: None,
    }
}

fn strip_mps_suffix(name: &str) -> String {
    name.strip_suffix(".mps.gz")
        .or_else(|| name.strip_suffix(".lp.gz"))
        .or_else(|| name.strip_suffix(".mps"))
        .or_else(|| name.strip_suffix(".lp"))
        .unwrap_or(name)
        .to_string()
}

fn build_model_response_from_numnom(
    m: numnom::Model,
    original_name: &str,
) -> Result<ModelResponse, String> {
    let num_cols = m.num_col as usize;
    let num_rows = m.num_row as usize;

    let mut variables = Vec::with_capacity(num_cols);
    for i in 0..num_cols {
        let var_type = match m.col_integrality[i] {
            numnom::VarType::Integer | numnom::VarType::SemiInteger
                if m.col_lower[i] == 0.0 && m.col_upper[i] == 1.0 =>
            {
                VarType::Binary
            }
            numnom::VarType::Integer | numnom::VarType::SemiInteger => VarType::Integer,
            _ => VarType::Continuous,
        };
        variables.push(Variable {
            name: m.col_names[i].clone(),
            var_type,
            lower: finite_or_none(m.col_lower[i]),
            upper: finite_or_none(m.col_upper[i]),
            obj: m.col_cost[i],
        });
    }

    // Convert CSC matrix to row-wise constraints
    let mut row_terms: Vec<Vec<Term>> = vec![Vec::new(); num_rows];
    for col in 0..num_cols {
        let start = m.a_matrix.start[col] as usize;
        let end = m.a_matrix.start[col + 1] as usize;
        for idx in start..end {
            let row = m.a_matrix.index[idx] as usize;
            let coeff = m.a_matrix.value[idx];
            let v = &variables[col];
            row_terms[row].push(Term {
                var_index: col,
                var_name: v.name.clone(),
                var_type: v.var_type,
                coeff,
            });
        }
    }

    let num_nz = m.a_matrix.value.len();
    let mut constraints = Vec::with_capacity(num_rows);
    for i in 0..num_rows {
        constraints.push(Constraint {
            native: None,
            expression: None,
            name: m.row_names[i].clone(),
            lower: finite_or_none(m.row_lower[i]),
            upper: finite_or_none(m.row_upper[i]),
            terms: std::mem::take(&mut row_terms[i]),
        });
    }

    let obj_sense = if m.obj_sense_minimize {
        "minimize".to_string()
    } else {
        "maximize".to_string()
    };

    let model_name = strip_mps_suffix(original_name);

    Ok(build_model_response(
        variables, constraints, num_nz, obj_sense, m.obj_offset, model_name,
    ))
}

fn extract_model_data_numnom(path: &str, original_name: &str) -> Result<ModelResponse, String> {
    let m = numnom::parse_mps_file(path)?;
    build_model_response_from_numnom(m, original_name)
}

/// Parse MPS data from a string (for WASM in-memory parsing).
pub fn extract_model_data_from_str(mps_text: &str, original_name: &str) -> Result<ModelResponse, String> {
    let m = numnom::parse_mps_str(mps_text)?;
    build_model_response_from_numnom(m, original_name)
}

pub fn extract_model_data(path: &str, original_name: &str) -> Result<ModelResponse, String> {
    let lower = original_name.to_ascii_lowercase();
    if lower.ends_with(".mps") || lower.ends_with(".mps.gz") {
        return extract_model_data_numnom(path, original_name);
    }

    extract_model_data_scip(path, original_name)
}

/// Extract one SCIP constraint in the same variable space as the displayed model.
unsafe fn scip_row(
    scip: *mut scip_sys::SCIP,
    cons: *mut scip_sys::SCIP_CONS,
    var_ptr_to_idx: &std::collections::HashMap<*mut scip_sys::SCIP_VAR, usize>,
    variables: &[Variable],
    transformed: bool,
    preserve_native: bool,
) -> Result<Option<(Constraint, usize)>, String> {
    unsafe {
        let handler = CStr::from_ptr(scip_sys::SCIPconshdlrGetName(scip_sys::SCIPconsGetHdlr(
            cons,
        )));
        if handler.to_bytes() == b"nonlinear" {
            let (nodes, support) = nonlinear::extract(cons, var_ptr_to_idx)?;
            return Ok(Some((
                Constraint {
                    name: CStr::from_ptr(scip_sys::SCIPconsGetName(cons))
                        .to_string_lossy()
                        .into_owned(),
                    lower: finite_or_none(scip_sys::SCIPgetLhsNonlinear(cons)),
                    upper: finite_or_none(scip_sys::SCIPgetRhsNonlinear(cons)),
                    native: None,
                    expression: Some(nodes),
                    terms: Vec::new(),
                },
                support,
            )));
        }
        let unavailable = || {
            if preserve_native {
                native_row::extract(scip, cons, var_ptr_to_idx, transformed)
            } else {
                Ok(None)
            }
        };
        if preserve_native
            && !matches!(
                handler.to_bytes(),
                b"linear" | b"setppc" | b"logicor" | b"knapsack" | b"varbound"
            )
        {
            return native_row::extract(scip, cons, var_ptr_to_idx, transformed);
        }
        let mut nvars_int: c_int = 0;
        let mut success: u32 = 0;
        scip_sys::SCIPgetConsNVars(scip, cons, &mut nvars_int, &mut success);
        if success != 0 && nvars_int == 0 && handler.to_bytes() == b"linear" {
            return Ok(Some((
                Constraint {
                    name: CStr::from_ptr(scip_sys::SCIPconsGetName(cons))
                        .to_string_lossy()
                        .into_owned(),
                    lower: finite_or_none(scip_sys::SCIPgetLhsLinear(scip, cons)),
                    upper: finite_or_none(scip_sys::SCIPgetRhsLinear(scip, cons)),
                    native: None,
                    expression: None,
                    terms: Vec::new(),
                },
                0,
            )));
        }
        if success == 0 || nvars_int <= 0 {
            return unavailable();
        }
        let nvars = nvars_int as usize;

        let mut cvars_buf: Vec<*mut scip_sys::SCIP_VAR> = vec![std::ptr::null_mut(); nvars];
        success = 0;
        scip_sys::SCIPgetConsVars(scip, cons, cvars_buf.as_mut_ptr(), nvars_int, &mut success);
        if success == 0 {
            return unavailable();
        }

        let mut cvals_buf: Vec<f64> = vec![0.0; nvars];
        success = 0;
        scip_sys::SCIPgetConsVals(scip, cons, cvals_buf.as_mut_ptr(), nvars_int, &mut success);
        if success == 0 {
            return unavailable();
        }

        success = 0;
        let lhs = scip_sys::SCIPconsGetLhs(scip, cons, &mut success);
        let lhs = if success != 0 { Some(lhs) } else { None };

        success = 0;
        let rhs = scip_sys::SCIPconsGetRhs(scip, cons, &mut success);
        let rhs = if success != 0 { Some(rhs) } else { None };

        let mut shift = 0.0;
        if transformed && cvars_buf.iter().any(|v| !var_ptr_to_idx.contains_key(v)) {
            // In particular, set packing and logic-or may contain negated columns.
            let mut required = 0;
            loop {
                let capacity = cvars_buf.len() as c_int;
                let rc = scip_sys::SCIPgetProbvarLinearSum(
                    scip,
                    cvars_buf.as_mut_ptr(),
                    cvals_buf.as_mut_ptr(),
                    &mut nvars_int,
                    capacity,
                    &mut shift,
                    &mut required,
                    1,
                );
                if rc != scip_sys::SCIP_Retcode_SCIP_OKAY {
                    return Err("Cannot resolve presolved columns".into());
                }
                if required <= capacity {
                    break;
                }
                cvars_buf.resize(required as usize, std::ptr::null_mut());
                cvals_buf.resize(required as usize, 0.0);
            }
        }
        let nvars = nvars_int as usize;
        let cons_name = CStr::from_ptr(scip_sys::SCIPconsGetName(cons))
            .to_string_lossy()
            .into_owned();

        let mut terms = Vec::with_capacity(nvars);
        for j in 0..nvars {
            if let Some(&var_idx) = var_ptr_to_idx.get(&cvars_buf[j]) {
                let v = &variables[var_idx];
                terms.push(Term {
                    var_index: var_idx,
                    var_name: v.name.clone(),
                    var_type: v.var_type,
                    coeff: cvals_buf[j],
                });
            }
        }

        if transformed && terms.len() != nvars {
            return unavailable();
        }
        let support = terms.len();
        Ok(Some((
            Constraint {
                native: None,
                expression: None,
                name: cons_name,
                lower: lhs.and_then(finite_or_none).map(|v| v - shift),
                upper: rhs.and_then(finite_or_none).map(|v| v - shift),
                terms,
            },
            support,
        )))
    }
}

fn extract_model_data_scip(path: &str, original_name: &str) -> Result<ModelResponse, String> {
    unsafe {
        let mut scip: *mut scip_sys::SCIP = std::ptr::null_mut();
        scip_sys::SCIPcreate(&mut scip);
        scip_sys::SCIPincludeDefaultPlugins(scip);
        scip_sys::SCIPsetIntParam(
            scip,
            CString::new("display/verblevel").unwrap().as_ptr(),
            0,
        );

        let c_path = CString::new(path).map_err(|e| format!("Invalid path: {}", e))?;
        let ret = scip_sys::SCIPreadProb(scip, c_path.as_ptr(), std::ptr::null());
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP failed to read problem (code {})", ret));
        }

        let num_vars = scip_sys::SCIPgetNOrigVars(scip) as usize;
        let vars_ptr = scip_sys::SCIPgetOrigVars(scip);
        let num_conss = scip_sys::SCIPgetNOrigConss(scip) as usize;
        let conss_ptr = scip_sys::SCIPgetOrigConss(scip);

        let scip_vars = if num_vars == 0 { &[] } else { std::slice::from_raw_parts(vars_ptr, num_vars) };
        let mut var_ptr_to_idx: std::collections::HashMap<*mut scip_sys::SCIP_VAR, usize> =
            std::collections::HashMap::with_capacity(num_vars);

        let mut variables = Vec::with_capacity(num_vars);
        for (i, &var) in scip_vars.iter().enumerate() {
            var_ptr_to_idx.insert(var, i);

            let name = CStr::from_ptr(scip_sys::SCIPvarGetName(var))
                .to_string_lossy()
                .into_owned();
            let lb = scip_sys::SCIPvarGetLbOriginal(var);
            let ub = scip_sys::SCIPvarGetUbOriginal(var);
            let obj = scip_sys::SCIPvarGetObj(var);
            let vtype = scip_sys::SCIPvarGetType(var);

            let var_type = match vtype {
                scip_sys::SCIP_Vartype_SCIP_VARTYPE_BINARY => VarType::Binary,
                scip_sys::SCIP_Vartype_SCIP_VARTYPE_INTEGER
                | scip_sys::SCIP_Vartype_SCIP_VARTYPE_IMPLINT => VarType::Integer,
                _ => VarType::Continuous,
            };

            variables.push(Variable {
                name,
                var_type,
                lower: finite_or_none(lb),
                upper: finite_or_none(ub),
                obj,
            });
        }

        let scip_conss = if num_conss == 0 { &[] } else { std::slice::from_raw_parts(conss_ptr, num_conss) };
        let mut constraints = Vec::new();
        let mut num_nz = 0usize;

        let nonlinear_model = path.to_ascii_lowercase().ends_with(".nl")
            || scip_conss.iter().any(|&cons| {
                CStr::from_ptr(scip_sys::SCIPconshdlrGetName(scip_sys::SCIPconsGetHdlr(cons))).to_bytes() == b"nonlinear"
            });
        for &cons in scip_conss {
            match scip_row(scip, cons, &var_ptr_to_idx, &variables, false, nonlinear_model) {
                Ok(Some((row, support))) => {
                    num_nz += support;
                    constraints.push(row);
                }
                Ok(None) => {}
                Err(error) => {
                    scip_sys::SCIPfree(&mut scip);
                    return Err(error);
                }
            }
        }

        // Never present a partial nonlinear formulation as the complete model.
        if nonlinear_model && constraints.len() != num_conss {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!(
                "Cannot inspect all model constraints ({} of {num_conss} supported)",
                constraints.len()
            ));
        }

        let obj_sense = match scip_sys::SCIPgetObjsense(scip) {
            scip_sys::SCIP_Objsense_SCIP_OBJSENSE_MINIMIZE => "minimize".to_string(),
            _ => "maximize".to_string(),
        };
        let obj_offset = scip_sys::SCIPgetOrigObjoffset(scip);

        scip_sys::SCIPfree(&mut scip);

        let model_name = strip_mps_suffix(original_name);

        Ok(build_model_response(
            variables, constraints, num_nz, obj_sense, obj_offset, model_name,
        ))
    }
}

pub fn extract_presolved_model_data_scip(
    path: &str,
    original_name: &str,
) -> Result<ModelResponse, String> {
    extract_presolved_model_data_scip_with_export(path, original_name, None)
}

/// Export the displayed SCIP state. NL and nonlinear LP inputs use a .cip
/// extension instead of .mps to preserve the nonlinear constraints.
pub fn extract_presolved_model_data_scip_with_export(
    path: &str,
    original_name: &str,
    export_path: Option<&str>,
) -> Result<ModelResponse, String> {
    unsafe {
        let mut scip: *mut scip_sys::SCIP = std::ptr::null_mut();
        scip_sys::SCIPcreate(&mut scip);
        scip_sys::SCIPincludeDefaultPlugins(scip);
        scip_sys::SCIPsetIntParam(
            scip,
            CString::new("display/verblevel").unwrap().as_ptr(),
            0,
        );

        let c_path = CString::new(path).map_err(|e| format!("Invalid path: {}", e))?;
        let ret = scip_sys::SCIPreadProb(scip, c_path.as_ptr(), std::ptr::null());
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP failed to read problem (code {})", ret));
        }

        let nonlinear_model = path.to_ascii_lowercase().ends_with(".nl")
            || (0..scip_sys::SCIPgetNOrigConss(scip) as usize).any(|i| {
                let cons = *scip_sys::SCIPgetOrigConss(scip).add(i);
                CStr::from_ptr(scip_sys::SCIPconshdlrGetName(scip_sys::SCIPconsGetHdlr(cons))).to_bytes() == b"nonlinear"
            });
        let ret = scip_sys::SCIPpresolve(scip);
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP presolve failed (code {})", ret));
        }

        let mut optimum = None;
        if nonlinear_model {
            match scip_sys::SCIPgetStatus(scip) {
                scip_sys::SCIP_Status_SCIP_STATUS_UNKNOWN
                    if scip_sys::SCIPgetStage(scip) == scip_sys::SCIP_Stage_SCIP_STAGE_PRESOLVED => {}
                scip_sys::SCIP_Status_SCIP_STATUS_OPTIMAL => {
                    optimum = Some(scip_sys::SCIPgetPrimalbound(scip));
                }
                status => {
                    let reason = match status {
                        scip_sys::SCIP_Status_SCIP_STATUS_INFEASIBLE => "infeasible",
                        scip_sys::SCIP_Status_SCIP_STATUS_UNBOUNDED => "unbounded",
                        scip_sys::SCIP_Status_SCIP_STATUS_INFORUNBD => "infeasible or unbounded",
                        _ => "interrupted",
                    };
                    scip_sys::SCIPfree(&mut scip);
                    return Err(format!("SCIP presolve: {reason}"));
                }
            }
        }
        let num_vars = scip_sys::SCIPgetNVars(scip) as usize;
        let vars_ptr = scip_sys::SCIPgetVars(scip);
        let num_conss = scip_sys::SCIPgetNConss(scip) as usize;
        let conss_ptr = scip_sys::SCIPgetConss(scip);

        let scip_vars = if num_vars == 0 { &[] } else { std::slice::from_raw_parts(vars_ptr, num_vars) };
        let mut var_ptr_to_idx: std::collections::HashMap<*mut scip_sys::SCIP_VAR, usize> =
            std::collections::HashMap::with_capacity(num_vars);

        let mut eliminated = Vec::new();
        let mut original_var_names = std::collections::HashMap::new();
        let orig_vars = scip_sys::SCIPgetOrigVars(scip);
        for i in 0..scip_sys::SCIPgetNOrigVars(scip) as usize {
            let orig = *orig_vars.add(i);
            let mut transformed = std::ptr::null_mut();
            let ret = scip_sys::SCIPgetTransformedVar(scip, orig, &mut transformed);
            if ret == scip_sys::SCIP_Retcode_SCIP_OKAY && !transformed.is_null() {
                if nonlinear_model && scip_sys::SCIPvarGetProbindex(transformed) < 0 {
                    let lb = scip_sys::SCIPvarGetLbGlobal(transformed);
                    let ub = scip_sys::SCIPvarGetUbGlobal(transformed);
                    eliminated.push((i, (lb == ub).then_some(lb)));
                }
                original_var_names.insert(transformed,
                    CStr::from_ptr(scip_sys::SCIPvarGetName(orig)).to_string_lossy().into_owned());
            }
        }
        let original_variable_names = scip_vars.iter()
            .map(|var| original_var_names.get(var).cloned()).collect();

        // SCIP stores the transformed objective in scaled minimization units.
        let scale = scip_sys::SCIPgetObjsense(scip) as f64 * scip_sys::SCIPgetTransObjscale(scip);
        let mut variables = Vec::with_capacity(num_vars);
        for (i, &var) in scip_vars.iter().enumerate() {
            var_ptr_to_idx.insert(var, i);

            let name = CStr::from_ptr(scip_sys::SCIPvarGetName(var))
                .to_string_lossy()
                .into_owned();
            let lb = scip_sys::SCIPvarGetLbGlobal(var);
            let ub = scip_sys::SCIPvarGetUbGlobal(var);
            let obj = scale * scip_sys::SCIPvarGetObj(var);
            let vtype = scip_sys::SCIPvarGetType(var);

            let var_type = match vtype {
                scip_sys::SCIP_Vartype_SCIP_VARTYPE_BINARY => VarType::Binary,
                scip_sys::SCIP_Vartype_SCIP_VARTYPE_INTEGER
                | scip_sys::SCIP_Vartype_SCIP_VARTYPE_IMPLINT => VarType::Integer,
                _ => VarType::Continuous,
            };

            variables.push(Variable {
                name,
                var_type,
                lower: finite_or_none(lb),
                upper: finite_or_none(ub),
                obj,
            });
        }

        // Query actual SCIP links; names alone are not evidence of provenance.
        let mut original_names = std::collections::HashMap::new();
        let orig_ptr = scip_sys::SCIPgetOrigConss(scip);
        for i in 0..scip_sys::SCIPgetNOrigConss(scip) as usize {
            let orig = *orig_ptr.add(i);
            let mut transformed = std::ptr::null_mut();
            let ret = scip_sys::SCIPgetTransformedCons(scip, orig, &mut transformed);
            if ret == scip_sys::SCIP_Retcode_SCIP_OKAY && !transformed.is_null() {
                let name = CStr::from_ptr(scip_sys::SCIPconsGetName(orig))
                    .to_string_lossy().into_owned();
                original_names.insert(transformed, name);
            }
        }
        let mut original_constraint_names = Vec::new();

        let scip_conss = if num_conss == 0 { &[] } else { std::slice::from_raw_parts(conss_ptr, num_conss) };
        let mut constraints = Vec::new();
        let mut num_nz = 0usize;

        for &cons in scip_conss {
            match scip_row(scip, cons, &var_ptr_to_idx, &variables, true, nonlinear_model) {
                Ok(Some((row, support))) => {
                    num_nz += support;
                    constraints.push(row);
                    original_constraint_names.push(original_names.get(&cons).cloned());
                }
                Ok(None) => {}
                Err(error) => {
                    scip_sys::SCIPfree(&mut scip);
                    return Err(error);
                }
            }
        }

        if nonlinear_model && constraints.len() != num_conss {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("Cannot display all presolved rows ({} of {num_conss} supported)", constraints.len()));
        }
        let obj_sense = match scip_sys::SCIPgetObjsense(scip) {
            scip_sys::SCIP_Objsense_SCIP_OBJSENSE_MINIMIZE => "minimize".to_string(),
            _ => "maximize".to_string(),
        };
        let obj_offset = scip_sys::SCIPretransformObj(scip, 0.0);

        if let Some(export_path) = export_path {
            let export_path = if nonlinear_model {
                std::path::Path::new(export_path).with_extension("cip")
            } else {
                std::path::PathBuf::from(export_path)
            };
            let Ok(output) = CString::new(export_path.to_string_lossy().as_bytes()) else {
                scip_sys::SCIPfree(&mut scip);
                return Err("Invalid export path".into());
            };
            let ret = scip_sys::SCIPwriteTransProblem(scip, output.as_ptr(), std::ptr::null(), 0);
            if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
                scip_sys::SCIPfree(&mut scip);
                return Err(format!("SCIP failed to export presolved model (code {})", ret));
            }
            if nonlinear_model && scip_sys::SCIPgetOrigObjoffset(scip) != 0.0 {
                if let Err(error) = nonlinear::set_cip_offset(&export_path, obj_offset / scale) {
                    scip_sys::SCIPfree(&mut scip);
                    return Err(error);
                }
            }
        }
        scip_sys::SCIPfree(&mut scip);

        let model_name = format!("{} (presolved by SCIP)", strip_mps_suffix(original_name));

        let mut response = build_model_response(
            variables, constraints, num_nz, obj_sense, obj_offset, model_name,
        );
        if nonlinear_model {
            response.presolve = Some(model::PresolveInfo { format: "cip".into(), optimum, eliminated });
        }
        response.original_constraint_names = Some(original_constraint_names);
        response.original_variable_names = Some(original_variable_names);
        Ok(response)
    }
}

pub fn extract_presolved_model_data(
    path: &str,
    original_name: &str,
) -> Result<ModelResponse, String> {
    use lio_highs::{ColProblem, LikeModel, Model, VarType as HighsVarType};

    let mut model = Model::new::<ColProblem>(ColProblem::default());
    model.make_quiet();
    model.read(path);
    model.presolve();

    let (
        num_cols,
        num_rows,
        num_nz,
        sense,
        offset,
        col_cost,
        col_lower,
        col_upper,
        row_lower,
        row_upper,
        row_data,
        integrality,
    ) = model.get_presolved_row_lp();

    // Try to get presolved column names; fall back to original names or generated names
    let col_names: Vec<String> = (0..num_cols)
        .map(|i| {
            model.get_col_name(i)
                .unwrap_or_else(|_| format!("x{}", i))
        })
        .collect();

    let mut variables = Vec::with_capacity(num_cols);
    for i in 0..num_cols {
        let var_type = match integrality[i] {
            HighsVarType::Integer if col_lower[i] == 0.0 && col_upper[i] == 1.0 => VarType::Binary,
            HighsVarType::Integer | HighsVarType::ImplicitInteger | HighsVarType::SemiInteger => {
                VarType::Integer
            }
            _ => VarType::Continuous,
        };
        variables.push(Variable {
            name: col_names[i].clone(),
            var_type,
            lower: finite_or_none(col_lower[i]),
            upper: finite_or_none(col_upper[i]),
            obj: col_cost[i],
        });
    }

    let mut constraints = Vec::with_capacity(num_rows);
    for i in 0..num_rows {
        let terms: Vec<Term> = row_data[i]
            .iter()
            .map(|&(col_idx, coeff)| {
                let v = &variables[col_idx];
                Term {
                    var_index: col_idx,
                    var_name: v.name.clone(),
                    var_type: v.var_type,
                    coeff,
                }
            })
            .collect();

        constraints.push(Constraint {
            native: None,
            expression: None,
            name: format!("R{}", i),
            lower: finite_or_none(row_lower[i]),
            upper: finite_or_none(row_upper[i]),
            terms,
        });
    }

    let obj_sense = match sense {
        lio_highs::Sense::Minimise => "minimize".to_string(),
        lio_highs::Sense::Maximise => "maximize".to_string(),
    };

    let model_name = format!(
        "{} (presolved by HiGHS)",
        strip_mps_suffix(original_name)
    );

    Ok(build_model_response(
        variables, constraints, num_nz, obj_sense, offset, model_name,
    ))
}

pub fn extract_cliques(path: &str) -> Result<CliqueResponse, String> {
    use lio_highs::{ColProblem, LikeModel, Model, VarType as HighsVarType};

    let mut model = Model::new::<ColProblem>(ColProblem::default());
    model.make_quiet();
    model.read(path);
    model.presolve();

    if !model.has_cliques() {
        return Ok(CliqueResponse {
            cliques: Vec::new(),
            variables: Vec::new(),
            num_cliques: 0,
        });
    }

    let raw_cliques = model
        .get_cliques()
        .map_err(|e| format!("Failed to get cliques: {:?}", e))?;

    let (
        num_cols, _, _, _, _, col_cost, col_lower, col_upper, _, _, _, integrality,
    ) = model.get_presolved_row_lp();

    let col_names: Vec<String> = (0..num_cols)
        .map(|i| {
            model
                .get_col_name(i)
                .unwrap_or_else(|_| format!("x{}", i))
        })
        .collect();

    let variables: Vec<CliqueVariable> = (0..num_cols)
        .map(|i| {
            let var_type = match integrality[i] {
                HighsVarType::Integer if col_lower[i] == 0.0 && col_upper[i] == 1.0 => {
                    VarType::Binary
                }
                HighsVarType::Integer
                | HighsVarType::ImplicitInteger
                | HighsVarType::SemiInteger => VarType::Integer,
                _ => VarType::Continuous,
            };
            CliqueVariable {
                name: col_names[i].clone(),
                var_type,
                lower: finite_or_none(col_lower[i]),
                upper: finite_or_none(col_upper[i]),
                obj: col_cost[i],
            }
        })
        .collect();

    let num_cliques = raw_cliques.len();
    let cliques: Vec<Vec<CliqueEntry>> = raw_cliques
        .into_iter()
        .map(|c| {
            c.into_iter()
                .map(|(col, val)| CliqueEntry {
                    col: col as usize,
                    val,
                    var_name: None,
                    var_index: None,
                    value: None,
                })
                .collect()
        })
        .collect();

    Ok(CliqueResponse {
        cliques,
        variables,
        num_cliques,
    })
}

/// Presolved LP data extracted in a specific variable ordering. Used to build
/// a fresh continuous LP via HiGHS regardless of which solver did the presolve.
struct PresolvedLpData {
    num_cols: usize,
    col_cost: Vec<f64>,
    col_lower: Vec<f64>,
    col_upper: Vec<f64>,
    row_lower: Vec<f64>,
    row_upper: Vec<f64>,
    row_data: Vec<Vec<(usize, f64)>>,
    sense: lio_highs::Sense,
    offset: f64,
}

/// Run SCIP presolve and pull out an LP-shaped view of the result, with
/// variables in the same order SCIP exposes via `SCIPgetVars` (which is the
/// order `extract_presolved_model_data_scip` uses for `modelData.variables`).
fn extract_scip_presolved_lp_data(path: &str) -> Result<PresolvedLpData, String> {
    unsafe {
        let mut scip: *mut scip_sys::SCIP = std::ptr::null_mut();
        scip_sys::SCIPcreate(&mut scip);
        scip_sys::SCIPincludeDefaultPlugins(scip);
        scip_sys::SCIPsetIntParam(
            scip,
            CString::new("display/verblevel").unwrap().as_ptr(),
            0,
        );

        let c_path = CString::new(path).map_err(|e| format!("Invalid path: {}", e))?;
        let ret = scip_sys::SCIPreadProb(scip, c_path.as_ptr(), std::ptr::null());
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP failed to read problem (code {})", ret));
        }
        let ret = scip_sys::SCIPpresolve(scip);
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP presolve failed (code {})", ret));
        }

        let num_cols = scip_sys::SCIPgetNVars(scip) as usize;
        let vars_ptr = scip_sys::SCIPgetVars(scip);
        let scip_vars = std::slice::from_raw_parts(vars_ptr, num_cols);

        let mut var_ptr_to_idx: std::collections::HashMap<*mut scip_sys::SCIP_VAR, usize> =
            std::collections::HashMap::with_capacity(num_cols);
        let mut col_cost = Vec::with_capacity(num_cols);
        let mut col_lower = Vec::with_capacity(num_cols);
        let mut col_upper = Vec::with_capacity(num_cols);
        for (i, &var) in scip_vars.iter().enumerate() {
            var_ptr_to_idx.insert(var, i);
            col_cost.push(scip_sys::SCIPvarGetObj(var));
            col_lower.push(scip_sys::SCIPvarGetLbGlobal(var));
            col_upper.push(scip_sys::SCIPvarGetUbGlobal(var));
        }

        let num_conss = scip_sys::SCIPgetNConss(scip) as usize;
        let conss_ptr = scip_sys::SCIPgetConss(scip);
        let scip_conss = std::slice::from_raw_parts(conss_ptr, num_conss);

        let mut row_lower: Vec<f64> = Vec::new();
        let mut row_upper: Vec<f64> = Vec::new();
        let mut row_data: Vec<Vec<(usize, f64)>> = Vec::new();
        const HIGHS_INF: f64 = 1e30;

        for &cons in scip_conss {
            let mut nvars_int: c_int = 0;
            let mut success: u32 = 0;
            scip_sys::SCIPgetConsNVars(scip, cons, &mut nvars_int, &mut success);
            if success == 0 || nvars_int <= 0 {
                continue;
            }
            let nvars = nvars_int as usize;

            let mut cvars_buf: Vec<*mut scip_sys::SCIP_VAR> = vec![std::ptr::null_mut(); nvars];
            success = 0;
            scip_sys::SCIPgetConsVars(scip, cons, cvars_buf.as_mut_ptr(), nvars_int, &mut success);
            if success == 0 {
                continue;
            }
            let mut cvals_buf: Vec<f64> = vec![0.0; nvars];
            success = 0;
            scip_sys::SCIPgetConsVals(scip, cons, cvals_buf.as_mut_ptr(), nvars_int, &mut success);
            if success == 0 {
                continue;
            }

            success = 0;
            let lhs = scip_sys::SCIPconsGetLhs(scip, cons, &mut success);
            let lhs = if success != 0 { lhs } else { -HIGHS_INF };
            success = 0;
            let rhs = scip_sys::SCIPconsGetRhs(scip, cons, &mut success);
            let rhs = if success != 0 { rhs } else { HIGHS_INF };

            let mut terms = Vec::with_capacity(nvars);
            for j in 0..nvars {
                if let Some(&var_idx) = var_ptr_to_idx.get(&cvars_buf[j]) {
                    terms.push((var_idx, cvals_buf[j]));
                }
            }
            if terms.is_empty() {
                continue;
            }

            row_lower.push(lhs);
            row_upper.push(rhs);
            row_data.push(terms);
        }

        let sense = match scip_sys::SCIPgetObjsense(scip) {
            scip_sys::SCIP_Objsense_SCIP_OBJSENSE_MINIMIZE => lio_highs::Sense::Minimise,
            _ => lio_highs::Sense::Maximise,
        };
        let offset = scip_sys::SCIPgetTransObjoffset(scip);

        scip_sys::SCIPfree(&mut scip);

        Ok(PresolvedLpData {
            num_cols,
            col_cost,
            col_lower,
            col_upper,
            row_lower,
            row_upper,
            row_data,
            sense,
            offset,
        })
    }
}

/// Build a continuous LP from presolved data + optional extra rows and solve via HiGHS.
fn solve_continuous_lp_from_data(
    data: &PresolvedLpData,
    extra_rows: &[ExtraRow],
    params: &str,
) -> Result<model::LpSolutionResponse, String> {
    use lio_highs::{ColProblem, LikeModel, Model};
    const HIGHS_INF: f64 = 1e30;

    let mut lp = Model::new::<ColProblem>(ColProblem::default());
    lp.make_quiet();
    lp.set_sense(data.sense);
    apply_highs_options(&mut lp, params)?;

    for i in 0..data.num_cols {
        lp.add_col(
            data.col_cost[i],
            data.col_lower[i]..=data.col_upper[i],
            std::iter::empty::<(usize, f64)>(),
        );
    }
    for i in 0..data.row_data.len() {
        lp.add_row(
            data.row_lower[i]..=data.row_upper[i],
            data.row_data[i].iter().copied(),
        );
    }
    for row in extra_rows.iter() {
        let lb = row.lower.unwrap_or(-HIGHS_INF);
        let ub = row.upper.unwrap_or(HIGHS_INF);
        lp.add_row(lb..=ub, row.coeffs.iter().copied());
    }

    let solved = lp
        .try_solve()
        .map_err(|(status, _)| format!("LP solve failed: {:?}", status))?;
    let status = format!("{:?}", solved.status());
    let obj = solved.obj_val() + data.offset;
    let solution = solved.get_solution();
    Ok(model::LpSolutionResponse {
        status,
        objective_value: obj,
        col_values: solution.columns().to_vec(),
        row_values: solution.rows().to_vec(),
        dual_values: solution.dual_rows().to_vec(),
    })
}

pub fn solve_root_lp(
    path: &str,
    presolved: bool,
    solver: &str,
    params: &str,
) -> Result<model::LpSolutionResponse, String> {
    use lio_highs::{ColProblem, LikeModel, Model};

    if presolved && solver == "scip" {
        let data = extract_scip_presolved_lp_data(path)?;
        return solve_continuous_lp_from_data(&data, &[], params);
    }

    let mut model = Model::new::<ColProblem>(ColProblem::default());
    model.make_quiet();
    model.read(path);
    apply_highs_options(&mut model, params)?;

    if !presolved {
        // Relax all integer/binary variables to continuous and solve
        let num_cols = model.num_cols();
        for i in 0..num_cols {
            let _ = model.change_col_integrality(i, false);
        }

        let solved = model
            .try_solve()
            .map_err(|(status, _)| format!("LP solve failed: {:?}", status))?;

        let status = format!("{:?}", solved.status());
        let obj = solved.obj_val();
        let solution = solved.get_solution();

        Ok(model::LpSolutionResponse {
            status,
            objective_value: obj,
            col_values: solution.columns().to_vec(),
            row_values: solution.rows().to_vec(),
            dual_values: solution.dual_rows().to_vec(),
        })
    } else {
        // Presolve, then build a fresh LP from the presolved data and solve it
        model.presolve();

        let (
            num_cols, num_rows, _num_nz, sense, offset,
            col_cost, col_lower, col_upper,
            row_lower, row_upper, row_data,
            _integrality,
        ) = model.get_presolved_row_lp();

        // Build a new continuous LP model from presolved data
        let mut lp = Model::new::<ColProblem>(ColProblem::default());
        lp.make_quiet();
        lp.set_sense(sense);
        apply_highs_options(&mut lp, params)?;

        // Add columns (all continuous)
        for i in 0..num_cols {
            lp.add_col(col_cost[i], col_lower[i]..=col_upper[i], std::iter::empty::<(usize, f64)>());
        }

        // Add rows with coefficients
        for i in 0..num_rows {
            lp.add_row(row_lower[i]..=row_upper[i], row_data[i].iter().copied());
        }

        let solved = lp
            .try_solve()
            .map_err(|(status, _)| format!("Presolved LP solve failed: {:?}", status))?;

        let status = format!("{:?}", solved.status());
        let obj = solved.obj_val() + offset;
        let solution = solved.get_solution();

        Ok(model::LpSolutionResponse {
            status,
            objective_value: obj,
            col_values: solution.columns().to_vec(),
            row_values: solution.rows().to_vec(),
            dual_values: solution.dual_rows().to_vec(),
        })
    }
}

/// A row to inject into the LP, expressed in the original variable indices.
/// `lower` / `upper` are optional (None → unbounded on that side).
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ExtraRow {
    pub lower: Option<f64>,
    pub upper: Option<f64>,
    /// (column index, coefficient) pairs — only non-zero entries.
    pub coeffs: Vec<(usize, f64)>,
}

/// Solve the continuous relaxation of the model plus user-provided extra rows
/// (e.g. derived cuts from the aggregation playground). `presolved` + `solver`
/// select the variable-index space the extra rows live in:
///   - `presolved=false`: original file (HiGHS reads it raw).
///   - `presolved=true, solver="highs"`: HiGHS presolve.
///   - `presolved=true, solver="scip"`: SCIP presolve, ordering matches
///     `extract_presolved_model_data_scip` (i.e. `modelData.variables`).
pub fn solve_lp_with_extra_rows(
    path: &str,
    presolved: bool,
    solver: &str,
    extra_rows: &[ExtraRow],
    params: &str,
) -> Result<model::LpSolutionResponse, String> {
    use lio_highs::{ColProblem, LikeModel, Model};
    const HIGHS_INF: f64 = 1e30;

    if presolved && solver == "scip" {
        let data = extract_scip_presolved_lp_data(path)?;
        return solve_continuous_lp_from_data(&data, extra_rows, params);
    }

    if !presolved {
        let mut model = Model::new::<ColProblem>(ColProblem::default());
        model.make_quiet();
        model.read(path);
        apply_highs_options(&mut model, params)?;

        let num_cols = model.num_cols();
        for i in 0..num_cols {
            let _ = model.change_col_integrality(i, false);
        }

        for row in extra_rows.iter() {
            let lb = row.lower.unwrap_or(-HIGHS_INF);
            let ub = row.upper.unwrap_or(HIGHS_INF);
            model.add_row(lb..=ub, row.coeffs.iter().copied());
        }

        let solved = model
            .try_solve()
            .map_err(|(status, _)| format!("LP solve failed: {:?}", status))?;

        let status = format!("{:?}", solved.status());
        let obj = solved.obj_val();
        let solution = solved.get_solution();
        return Ok(model::LpSolutionResponse {
            status,
            objective_value: obj,
            col_values: solution.columns().to_vec(),
            row_values: solution.rows().to_vec(),
            dual_values: solution.dual_rows().to_vec(),
        });
    }

    // HiGHS-presolved path: extract presolved row-LP data and solve fresh.
    let mut base = Model::new::<ColProblem>(ColProblem::default());
    base.make_quiet();
    base.read(path);
    base.presolve();

    let (
        num_cols, num_rows, _num_nz, sense, offset,
        col_cost, col_lower, col_upper,
        row_lower, row_upper, row_data,
        _integrality,
    ) = base.get_presolved_row_lp();

    let mut lp = Model::new::<ColProblem>(ColProblem::default());
    lp.make_quiet();
    lp.set_sense(sense);
    apply_highs_options(&mut lp, params)?;

    for i in 0..num_cols {
        lp.add_col(col_cost[i], col_lower[i]..=col_upper[i], std::iter::empty::<(usize, f64)>());
    }
    for i in 0..num_rows {
        lp.add_row(row_lower[i]..=row_upper[i], row_data[i].iter().copied());
    }
    for row in extra_rows.iter() {
        let lb = row.lower.unwrap_or(-HIGHS_INF);
        let ub = row.upper.unwrap_or(HIGHS_INF);
        lp.add_row(lb..=ub, row.coeffs.iter().copied());
    }

    let solved = lp
        .try_solve()
        .map_err(|(status, _)| format!("Presolved LP solve failed: {:?}", status))?;
    let status = format!("{:?}", solved.status());
    let obj = solved.obj_val() + offset;
    let solution = solved.get_solution();
    Ok(model::LpSolutionResponse {
        status,
        objective_value: obj,
        col_values: solution.columns().to_vec(),
        row_values: solution.rows().to_vec(),
        dual_values: solution.dual_rows().to_vec(),
    })
}

/// Solve the relaxation keeping only the given constraints (+ variable bounds).
/// If `lp_mode` is true, relax integrality first.
pub fn solve_constraint_subset(
    path: &str,
    keep_indices: &[usize],
    lp_mode: bool,
    params: &str,
) -> Result<model::LpSolutionResponse, String> {
    use lio_highs::{ColProblem, LikeModel, Model};

    let mut model = Model::new::<ColProblem>(ColProblem::default());
    model.make_quiet();
    model.read(path);
    apply_highs_options(&mut model, params)?;

    let num_rows = model.num_rows();
    let keep_set: std::collections::HashSet<usize> = keep_indices.iter().copied().collect();

    // Collect variable indices that appear in the kept constraints
    let (_, _, _, _, _, _, _, _, _, _, row_data, _) = model.get_row_lp();
    let mut used_cols: std::collections::HashSet<usize> = std::collections::HashSet::new();
    for &idx in keep_indices {
        if idx < row_data.len() {
            for &(col, _) in &row_data[idx] {
                used_cols.insert(col);
            }
        }
    }

    // Delete all rows not in the keep set
    let rows_to_delete: Vec<usize> = (0..num_rows)
        .filter(|r| !keep_set.contains(r))
        .collect();
    model.del_rows(rows_to_delete);

    // Fix variables not in kept constraints to zero (set bounds to [0,0])
    // This prevents unboundedness from free variables outside the constraint set
    let num_cols = model.num_cols();
    for i in 0..num_cols {
        if !used_cols.contains(&i) {
            let _ = model.change_col_bounds(i, 0.0..=0.0);
        }
    }

    // Disable presolve — for small subproblems, HiGHS presolve can reduce
    // the problem to trivial and not populate solution values correctly.
    model.set_option("presolve", "off");

    if lp_mode {
        let num_cols = model.num_cols();
        for i in 0..num_cols {
            let _ = model.change_col_integrality(i, false);
        }
    }

    let solved = model
        .try_solve()
        .map_err(|(status, _)| format!("Solve failed: {:?}", status))?;

    let status = format!("{:?}", solved.status());
    let obj = solved.obj_val();
    let solution = solved.get_solution();

    Ok(model::LpSolutionResponse {
        status,
        objective_value: obj,
        col_values: solution.columns().to_vec(),
        row_values: solution.rows().to_vec(),
        dual_values: solution.dual_rows().to_vec(),
    })
}

pub fn extract_reductions(path: &str) -> Result<ReductionsResponse, String> {
    use lio_highs::{ColProblem, Model};

    let mut model = Model::new::<ColProblem>(ColProblem::default());
    model.make_quiet();
    model.read(path);
    model.presolve();

    let reductions = model
        .get_presolve_reductions()
        .map_err(|e| format!("Failed to get reductions: {:?}", e))?;

    let items = reductions
        .iter()
        .map(|r| PresolveReductionItem {
            reduction_type: r.reduction_type.to_string(),
            col: r.col,
            row: r.row,
            value: r.value,
            source: r.source.to_string(),
            description: r.to_string(),
        })
        .collect();

    Ok(ReductionsResponse { reductions: items })
}

/// Walk cub's `PostsolveStack` and turn each `Transform` into a
/// `PresolveReductionItem` so the matrix-stepper can scrub through
/// the reductions cub recorded.
pub fn extract_reductions_cub(path: &str) -> Result<ReductionsResponse, String> {
    use cub::{PresolveOptions, Transform, presolve, read_mps};

    let model = read_mps(std::path::Path::new(path))
        .map_err(|e| format!("cub read_mps failed: {e}"))?;
    let (_reduced, stack) = presolve(model, &PresolveOptions::default())
        .map_err(|e| format!("cub presolve failed: {e}"))?;

    let items = stack
        .ops
        .iter()
        .map(|op| match op {
            Transform::DroppedRow { row } => PresolveReductionItem {
                reduction_type: "DroppedRow".to_string(),
                col: -1,
                row: *row as i32,
                value: 0.0,
                source: "cub".to_string(),
                description: format!("row {row} dropped (redundant or substituted)"),
            },
            Transform::Coordinate { col, scale, offset } => PresolveReductionItem {
                reduction_type: "Coordinate".to_string(),
                col: *col as i32,
                row: -1,
                value: *scale,
                source: "cub".to_string(),
                description: format!("col {col} restored as {scale} · reduced col {col} + {offset}"),
            },
            Transform::FixedCol { col, value } => PresolveReductionItem {
                reduction_type: "FixedCol".to_string(),
                col: *col as i32,
                row: -1,
                value: *value,
                source: "cub".to_string(),
                description: format!("col {col} fixed to {value}"),
            },
            Transform::AffineSubst {
                col,
                other,
                scale,
                offset,
            } => PresolveReductionItem {
                reduction_type: "AffineSubst".to_string(),
                col: *col as i32,
                row: -1,
                value: *scale,
                source: "cub".to_string(),
                description: format!("col {col} = {scale} · col {other} + {offset}"),
            },
            Transform::RowSubst { col, pivot, .. } => PresolveReductionItem {
                reduction_type: "RowSubst".to_string(),
                col: *col as i32,
                row: -1,
                value: *pivot,
                source: "cub".to_string(),
                description: format!("col {col} substituted via equation row (pivot {pivot})"),
            },
            Transform::MergeCols {
                keeper,
                dropped,
                scale,
                integer,
                ..
            } => PresolveReductionItem {
                reduction_type: "MergeCols".to_string(),
                col: *dropped as i32,
                row: -1,
                value: *scale,
                source: "cub".to_string(),
                description: format!(
                    "col {dropped} merged into col {keeper} (scale={scale}, integer={integer})"
                ),
            },
        })
        .collect();

    Ok(ReductionsResponse { reductions: items })
}

pub fn extract_cliques_implications_highs(path: &str) -> Result<CliquesImplicationsResponse, String> {
    use lio_highs::{ColProblem, ImplicationBoundType, Model};

    let mut model = Model::new::<ColProblem>(ColProblem::default());
    model.make_quiet();
    model.read(path);
    model.presolve();

    let (num_cols, _, _, _, _, _, col_lower, col_upper, _, _, _, integrality) =
        model.get_presolved_row_lp();

    let col_names: Vec<String> = (0..num_cols).map(|i| format!("x{}", i)).collect();

    let is_binary: Vec<bool> = (0..num_cols)
        .map(|i| {
            matches!(integrality[i], lio_highs::VarType::Integer)
                && col_lower[i] == 0.0
                && col_upper[i] == 1.0
        })
        .collect();

    // Extract cliques
    let mut cliques = Vec::new();
    if model.has_cliques() {
        if let Ok(raw_cliques) = model.get_cliques() {
            for (id, members) in raw_cliques.into_iter().enumerate() {
                let entries: Vec<CliqueEntry> = members
                    .iter()
                    .map(|&(col, val)| CliqueEntry {
                        col,
                        val,
                        var_name: Some(col_names
                            .get(col)
                            .cloned()
                            .unwrap_or_else(|| format!("x{}", col))),
                        var_index: Some(col),
                        value: Some(val),
                    })
                    .collect();
                cliques.push(Clique {
                    id,
                    is_equation: false,
                    members: entries,
                });
            }
        }
    }

    // Extract implications
    let mut implications = Vec::new();
    if model.has_implications() {
        for col in 0..num_cols {
            if !is_binary[col] {
                continue;
            }
            for val in [false, true] {
                if let Ok(impls) = model.get_implications(col, val) {
                    for imp in impls {
                        implications.push(ImplicationEntry {
                            from_var_name: col_names[col].clone(),
                            from_var_index: col,
                            from_value: val,
                            to_var_name: col_names
                                .get(imp.column)
                                .cloned()
                                .unwrap_or_else(|| format!("x{}", imp.column)),
                            to_var_index: imp.column,
                            bound_type: match imp.bound_type {
                                ImplicationBoundType::Lower => "lower".to_string(),
                                ImplicationBoundType::Upper => "upper".to_string(),
                            },
                            bound_value: imp.bound_value,
                            kind: "probing".to_string(),
                            coefficient: None,
                            constant: None,
                        });
                    }
                }
            }
        }
    }

    // Extract variable-bound implications (VUBs/VLBs): unconditional linear
    // relations `x_col <=/>= coef * x_bin + constant` found during presolve.
    // These are not part of the binary probing implications above.
    if model.has_var_bounds() {
        if let Ok(var_bounds) = model.get_var_bounds() {
            for vb in var_bounds {
                let to = vb.column;
                let from = vb.binary_column;
                implications.push(ImplicationEntry {
                    from_var_name: col_names
                        .get(from)
                        .cloned()
                        .unwrap_or_else(|| format!("x{}", from)),
                    from_var_index: from,
                    from_value: true,
                    to_var_name: col_names
                        .get(to)
                        .cloned()
                        .unwrap_or_else(|| format!("x{}", to)),
                    to_var_index: to,
                    bound_type: match vb.bound_type {
                        ImplicationBoundType::Lower => "lower".to_string(),
                        ImplicationBoundType::Upper => "upper".to_string(),
                    },
                    bound_value: vb.constant,
                    kind: "variable_bound".to_string(),
                    coefficient: Some(vb.coefficient),
                    constant: Some(vb.constant),
                });
            }
        }
    }

    Ok(CliquesImplicationsResponse {
        solver: "highs".to_string(),
        num_cliques: cliques.len(),
        num_implications: implications.len(),
        cliques,
        implications,
    })
}

pub fn extract_cliques_implications_scip(path: &str) -> Result<CliquesImplicationsResponse, String> {
    unsafe {
        let mut scip: *mut scip_sys::SCIP = std::ptr::null_mut();
        scip_sys::SCIPcreate(&mut scip);
        scip_sys::SCIPincludeDefaultPlugins(scip);
        scip_sys::SCIPsetIntParam(
            scip,
            CString::new("display/verblevel").unwrap().as_ptr(),
            0,
        );

        let c_path = CString::new(path).map_err(|e| format!("Invalid path: {}", e))?;
        let ret = scip_sys::SCIPreadProb(scip, c_path.as_ptr(), std::ptr::null());
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP failed to read problem (code {})", ret));
        }

        let ret = scip_sys::SCIPpresolve(scip);
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP presolve failed (code {})", ret));
        }

        // Build var pointer -> (index, name) map for transformed vars
        let num_vars = scip_sys::SCIPgetNVars(scip) as usize;
        let vars_ptr = scip_sys::SCIPgetVars(scip);
        let scip_vars = std::slice::from_raw_parts(vars_ptr, num_vars);

        let mut var_ptr_to_idx: std::collections::HashMap<*mut scip_sys::SCIP_VAR, usize> =
            std::collections::HashMap::with_capacity(num_vars);
        let mut var_names: Vec<String> = Vec::with_capacity(num_vars);

        for (i, &var) in scip_vars.iter().enumerate() {
            var_ptr_to_idx.insert(var, i);
            let name = CStr::from_ptr(scip_sys::SCIPvarGetName(var))
                .to_string_lossy()
                .into_owned();
            var_names.push(name);
        }

        // Extract cliques from clique table
        let num_cliques = scip_sys::SCIPgetNCliques(scip) as usize;
        let cliques_ptr = scip_sys::SCIPgetCliques(scip);
        let scip_cliques = if num_cliques > 0 && !cliques_ptr.is_null() {
            std::slice::from_raw_parts(cliques_ptr, num_cliques)
        } else {
            &[]
        };

        let mut cliques = Vec::with_capacity(num_cliques);
        for (id, &clq) in scip_cliques.iter().enumerate() {
            let nvars = scip_sys::SCIPcliqueGetNVars(clq) as usize;
            let cvars = scip_sys::SCIPcliqueGetVars(clq);
            let cvals = scip_sys::SCIPcliqueGetValues(clq);
            let is_eq = scip_sys::SCIPcliqueIsEquation(clq) != 0;

            let cvars_slice = std::slice::from_raw_parts(cvars, nvars);
            let cvals_slice = std::slice::from_raw_parts(cvals, nvars);

            let mut members = Vec::with_capacity(nvars);
            for j in 0..nvars {
                if let Some(&idx) = var_ptr_to_idx.get(&cvars_slice[j]) {
                    members.push(CliqueEntry {
                        col: idx,
                        val: cvals_slice[j] != 0,
                        var_name: Some(var_names[idx].clone()),
                        var_index: Some(idx),
                        value: Some(cvals_slice[j] != 0),
                    });
                }
            }

            cliques.push(Clique {
                id,
                is_equation: is_eq,
                members,
            });
        }

        // Extract implications
        let total_implications = scip_sys::SCIPgetNImplications(scip) as usize;
        let mut implications = Vec::new();

        for (i, &var) in scip_vars.iter().enumerate() {
            let vtype = scip_sys::SCIPvarGetType(var);
            if vtype != scip_sys::SCIP_Vartype_SCIP_VARTYPE_BINARY {
                continue;
            }

            for fix in [0u32, 1u32] {
                let nimps = scip_sys::SCIPvarGetNImpls(var, fix) as usize;
                if nimps == 0 {
                    continue;
                }
                let imp_vars = scip_sys::SCIPvarGetImplVars(var, fix);
                let imp_types = scip_sys::SCIPvarGetImplTypes(var, fix);
                let imp_bounds = scip_sys::SCIPvarGetImplBounds(var, fix);
                if imp_vars.is_null() || imp_types.is_null() || imp_bounds.is_null() {
                    continue;
                }

                let imp_vars_slice = std::slice::from_raw_parts(imp_vars, nimps);
                let imp_types_slice: &[u32] =
                    std::slice::from_raw_parts(imp_types as *const u32, nimps);
                let imp_bounds_slice = std::slice::from_raw_parts(imp_bounds, nimps);

                for j in 0..nimps {
                    if let Some(&to_idx) = var_ptr_to_idx.get(&imp_vars_slice[j]) {
                        let bt =
                            if imp_types_slice[j] == scip_sys::SCIP_BoundType_SCIP_BOUNDTYPE_LOWER
                            {
                                "lower"
                            } else {
                                "upper"
                            };
                        implications.push(ImplicationEntry {
                            from_var_name: var_names[i].clone(),
                            from_var_index: i,
                            from_value: fix != 0,
                            to_var_name: var_names[to_idx].clone(),
                            to_var_index: to_idx,
                            bound_type: bt.to_string(),
                            bound_value: imp_bounds_slice[j],
                            kind: "probing".to_string(),
                            coefficient: None,
                            constant: None,
                        });
                    }
                }
            }
        }

        scip_sys::SCIPfree(&mut scip);

        Ok(CliquesImplicationsResponse {
            solver: "scip".to_string(),
            num_cliques: cliques.len(),
            num_implications: if implications.is_empty() {
                total_implications
            } else {
                implications.len()
            },
            cliques,
            implications,
        })
    }
}

pub fn extract_symmetry_scip(path: &str) -> Result<SymmetryResponse, String> {
    unsafe {
        let mut scip: *mut scip_sys::SCIP = std::ptr::null_mut();
        scip_sys::SCIPcreate(&mut scip);
        scip_sys::SCIPincludeDefaultPlugins(scip);
        scip_sys::SCIPsetIntParam(
            scip,
            CString::new("display/verblevel").unwrap().as_ptr(),
            0,
        );

        let c_path = CString::new(path).map_err(|e| format!("Invalid path: {}", e))?;
        let ret = scip_sys::SCIPreadProb(scip, c_path.as_ptr(), std::ptr::null());
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP failed to read problem (code {})", ret));
        }

        let ret = scip_sys::SCIPpresolve(scip);
        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIP presolve failed (code {})", ret));
        }

        let mut npermvars: c_int = 0;
        let mut permvars: *mut *mut scip_sys::SCIP_VAR = std::ptr::null_mut();
        let mut nperms: c_int = 0;
        let mut perms: *mut *mut c_int = std::ptr::null_mut();
        let mut log10groupsize: f64 = 0.0;
        let mut binvaraffected: u32 = 0;
        let mut components: *mut c_int = std::ptr::null_mut();
        let mut componentbegins: *mut c_int = std::ptr::null_mut();
        let mut vartocomponent: *mut c_int = std::ptr::null_mut();
        let mut ncomponents: c_int = 0;

        let ret = scip_sys::SCIPgetSymmetry(
            scip,
            &mut npermvars,
            &mut permvars,
            std::ptr::null_mut(), // permvarmap - not needed
            &mut nperms,
            &mut perms,
            std::ptr::null_mut(), // permstrans - not needed
            &mut log10groupsize,
            &mut binvaraffected,
            &mut components,
            &mut componentbegins,
            &mut vartocomponent,
            &mut ncomponents,
        );

        if ret != scip_sys::SCIP_Retcode_SCIP_OKAY {
            scip_sys::SCIPfree(&mut scip);
            return Err(format!("SCIPgetSymmetry failed (code {})", ret));
        }

        // Build var name lookup for permvars
        let permvar_names: Vec<String> = if npermvars > 0 && !permvars.is_null() {
            let pv = std::slice::from_raw_parts(permvars, npermvars as usize);
            pv.iter()
                .map(|&var| {
                    CStr::from_ptr(scip_sys::SCIPvarGetName(var))
                        .to_string_lossy()
                        .into_owned()
                })
                .collect()
        } else {
            Vec::new()
        };

        // Extract component structure
        let mut sym_components = Vec::new();
        if ncomponents > 0 && !components.is_null() && !componentbegins.is_null() {
            let comp_begins =
                std::slice::from_raw_parts(componentbegins, (ncomponents + 1) as usize);
            let comp_generators =
                std::slice::from_raw_parts(components, comp_begins[ncomponents as usize] as usize);

            // For each component, collect the affected variable indices
            // by looking at which permvars are moved by the generators in this component
            for c in 0..ncomponents as usize {
                let gen_start = comp_begins[c] as usize;
                let gen_end = comp_begins[c + 1] as usize;

                let mut affected_vars: std::collections::BTreeSet<usize> =
                    std::collections::BTreeSet::new();

                if nperms > 0 && !perms.is_null() {
                    let perms_slice = std::slice::from_raw_parts(perms, nperms as usize);
                    for g in gen_start..gen_end {
                        let gen_idx = comp_generators[g] as usize;
                        if gen_idx < nperms as usize {
                            let perm =
                                std::slice::from_raw_parts(perms_slice[gen_idx], npermvars as usize);
                            for i in 0..npermvars as usize {
                                if perm[i] != i as c_int {
                                    affected_vars.insert(i);
                                }
                            }
                        }
                    }
                }

                let var_indices: Vec<usize> = affected_vars.into_iter().collect();
                let var_names: Vec<String> = var_indices
                    .iter()
                    .map(|&i| {
                        permvar_names
                            .get(i)
                            .cloned()
                            .unwrap_or_else(|| format!("x{}", i))
                    })
                    .collect();

                sym_components.push(SymmetryComponent {
                    id: c,
                    var_indices,
                    var_names,
                });
            }
        }

        let resp = SymmetryResponse {
            num_generators: nperms,
            num_permvars: npermvars,
            num_components: ncomponents,
            log10_group_size: log10groupsize,
            bin_var_affected: binvaraffected != 0,
            components: sym_components,
        };

        scip_sys::SCIPfree(&mut scip);
        Ok(resp)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_mps_from_str() {
        let mps = "NAME          test
ROWS
 N  OBJ
 L  C1
 G  C2
COLUMNS
    x1  OBJ  1.0  C1  1.0
    x1  C2  2.0
    MARKER  'MARKER'  'INTORG'
    x2  OBJ  2.0  C1  3.0
    x2  C2  1.0
    MARKER  'MARKER'  'INTEND'
RHS
    RHS  C1  10.0  C2  5.0
BOUNDS
 UP  BND  x1  100.0
 UP  BND  x2  1.0
ENDATA
";
        let resp = extract_model_data_from_str(mps, "test_model.mps").unwrap();
        assert_eq!(resp.name, "test_model");
        assert_eq!(resp.obj_sense, "minimize");
        assert_eq!(resp.stats.num_vars, 2);
        assert_eq!(resp.stats.num_constraints, 2);
        assert_eq!(resp.stats.num_nonzeros, 4);
        let x1 = resp.variables.iter().find(|v| v.name == "x1").unwrap();
        let x2 = resp.variables.iter().find(|v| v.name == "x2").unwrap();
        assert_eq!(x1.var_type, VarType::Continuous);
        assert_eq!(x2.var_type, VarType::Binary);
    }

    #[test]
    fn test_presolved_has_col_names() {
        let path = "static/instances/dcmulti.mps.gz";
        if !std::path::Path::new(path).exists() {
            eprintln!("Skipping test: {} not found", path);
            return;
        }
        let resp = extract_presolved_model_data(path, "dcmulti.mps.gz").unwrap();
        eprintln!("Presolved: {} vars, first 5 names: {:?}",
            resp.variables.len(),
            resp.variables.iter().take(5).map(|v| &v.name).collect::<Vec<_>>());
        // dcmulti has names like D111, not x0/x1
        assert!(resp.variables.iter().any(|v| v.name.starts_with('D')),
            "Expected original variable names like D111 in presolved model");
    }

    #[test]
    fn test_single_constraint_solve() {
        // Test with a simple set partitioning: x1 + x2 + x3 = 1, all binary
        let mps = "NAME          test
ROWS
 N  OBJ
 E  SP1
COLUMNS
    MARKER  'MARKER'  'INTORG'
    x1  OBJ  1.0  SP1  1.0
    x2  OBJ  2.0  SP1  1.0
    x3  OBJ  3.0  SP1  1.0
    MARKER  'MARKER'  'INTEND'
RHS
    RHS  SP1  1.0
BOUNDS
 UP  BND  x1  1.0
 UP  BND  x2  1.0
 UP  BND  x3  1.0
ENDATA
";
        let path = "/tmp/test_single_cons.mps";
        std::fs::write(path, mps).unwrap();

        let result = solve_constraint_subset(path, &[0], true, "").unwrap();
        eprintln!("Status: {}", result.status);
        eprintln!("Obj: {}", result.objective_value);
        eprintln!("Col values: {:?}", result.col_values);
        assert_eq!(result.status, "Optimal");
        // x1 should be 1 (cheapest), x2=x3=0
        assert!((result.objective_value - 1.0).abs() < 1e-6, "obj should be 1, got {}", result.objective_value);
        assert!((result.col_values[0] - 1.0).abs() < 1e-6, "x1 should be 1, got {}", result.col_values[0]);
    }

    #[test]
    fn test_single_constraint_real_instance() {
        let path = "static/instances/markshare_4_0.mps.gz";
        if !std::path::Path::new(path).exists() {
            eprintln!("Skipping: {} not found", path);
            return;
        }
        // Parse to find an equality constraint
        let model_data = extract_model_data(path, "markshare_4_0.mps.gz").unwrap();
        let eq_idx = model_data.constraints.iter().position(|c| {
            c.lower.is_some() && c.upper.is_some()
                && (c.lower.unwrap() - c.upper.unwrap()).abs() < 1e-10
                && !c.terms.is_empty()
        });
        if let Some(idx) = eq_idx {
            let c = &model_data.constraints[idx];
            eprintln!("Testing constraint {} (idx {}): {} terms, rhs={:?}",
                c.name, idx, c.terms.len(), c.lower);
            let result = solve_constraint_subset(path, &[idx], true, "").unwrap();
            eprintln!("Status: {}, Obj: {}", result.status, result.objective_value);
            let nz: Vec<_> = c.terms.iter()
                .filter(|t| result.col_values[t.var_index].abs() > 1e-10)
                .map(|t| format!("{}={}", t.var_name, result.col_values[t.var_index]))
                .collect();
            eprintln!("Nonzero vars in constraint: {:?}", nz);
            // For an equality with RHS != 0, at least one variable must be nonzero
            if c.lower.unwrap().abs() > 1e-10 {
                assert!(!nz.is_empty(), "Equality constraint with nonzero RHS should have nonzero solution values");
            }
        }
    }

    #[test]
    fn test_numnom_vs_highs_row_order() {
        use lio_highs::{ColProblem, LikeModel, Model};

        let path = "static/instances/markshare_4_0.mps.gz";
        if !std::path::Path::new(path).exists() {
            eprintln!("Skipping: {} not found", path);
            return;
        }

        // numnom row names (what frontend shows)
        let numnom_data = extract_model_data(path, "markshare_4_0.mps.gz").unwrap();
        let numnom_names: Vec<&str> = numnom_data.constraints.iter().map(|c| c.name.as_str()).collect();

        // HiGHS row order (what solve_constraint_subset uses)
        let mut model = Model::new::<ColProblem>(ColProblem::default());
        model.make_quiet();
        model.read(path);
        let (_, num_rows, _, _, _, _, _, _, row_lower, row_upper, row_data, _) = model.get_row_lp();

        eprintln!("numnom rows: {}, HiGHS rows: {}", numnom_names.len(), num_rows);
        eprintln!("numnom first 5: {:?}", &numnom_names[..5.min(numnom_names.len())]);
        eprintln!("numnom row 0 terms: {}", numnom_data.constraints[0].terms.len());
        eprintln!("HiGHS row 0 terms: {}", row_data[0].len());
        eprintln!("numnom row 0 RHS: {:?}/{:?}", numnom_data.constraints[0].lower, numnom_data.constraints[0].upper);
        eprintln!("HiGHS row 0 bounds: {}/{}", row_lower[0], row_upper[0]);
    }

    #[test]
    fn test_scip_parse_mps() {
        let mps = r#"NAME          test
ROWS
 N  OBJ
 L  C1
 G  C2
COLUMNS
    x1  OBJ  1.0  C1  1.0
    x1  C2  2.0
    MARKER  'MARKER'  'INTORG'
    x2  OBJ  2.0  C1  3.0
    x2  C2  1.0
    MARKER  'MARKER'  'INTEND'
RHS
    RHS  C1  10.0  C2  5.0
BOUNDS
 UP  BND  x1  100.0
 UP  BND  x2  1.0
ENDATA
"#;
        let path = "/tmp/test_scip_parse.mps";
        std::fs::write(path, mps).unwrap();

        let resp = extract_model_data(path, "test_model.mps").unwrap();
        assert_eq!(resp.name, "test_model");
        assert_eq!(resp.obj_sense, "minimize");
        assert_eq!(resp.stats.num_vars, 2);
        assert_eq!(resp.stats.num_constraints, 2);
        assert_eq!(resp.stats.num_nonzeros, 4);
        let x1 = resp.variables.iter().find(|v| v.name == "x1").unwrap();
        let x2 = resp.variables.iter().find(|v| v.name == "x2").unwrap();
        assert_eq!(x1.var_type, VarType::Continuous);
        assert_eq!(x2.var_type, VarType::Binary);
    }

}
