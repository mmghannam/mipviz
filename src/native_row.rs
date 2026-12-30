//! Preserve handler-specific constraints (AND, XOR, SOS, bound disjunctions,
//! etc.) without interpreting their operands or weights as linear terms.
use crate::model::{Constraint, NativeRow};
use scip_sys::*;
use std::collections::HashMap;
use std::ffi::CStr;

pub(super) unsafe fn extract(
    scip: *mut SCIP,
    cons: *mut SCIP_CONS,
    indices: &HashMap<*mut SCIP_VAR, usize>,
    transformed: bool,
) -> Result<Option<(Constraint, usize)>, String> {
    unsafe {
        let handler = CStr::from_ptr(SCIPconshdlrGetName(SCIPconsGetHdlr(cons)))
            .to_string_lossy()
            .into_owned();
        let name = CStr::from_ptr(SCIPconsGetName(cons))
            .to_string_lossy()
            .into_owned();
        let error = || format!("SCIP could not describe {handler} constraint {name}");
        let mut n = 0;
        let mut success = 0;
        if SCIPgetConsNVars(scip, cons, &mut n, &mut success) != SCIP_Retcode_SCIP_OKAY
            || success == 0
            || n < 0
        {
            return Err(error());
        }
        let mut vars = vec![std::ptr::null_mut(); n as usize];
        if n > 0
            && (SCIPgetConsVars(scip, cons, vars.as_mut_ptr(), n, &mut success)
                != SCIP_Retcode_SCIP_OKAY
                || success == 0)
        {
            return Err(error());
        }
        // A logical literal can refer to a negated or aggregated column.
        if transformed && vars.iter().any(|v| !indices.contains_key(v)) {
            loop {
                let mut required = 0;
                let capacity = vars.len() as i32;
                if SCIPgetActiveVars(scip, vars.as_mut_ptr(), &mut n, capacity, &mut required)
                    != SCIP_Retcode_SCIP_OKAY
                {
                    return Err(error());
                }
                if required <= capacity {
                    break;
                }
                vars.resize(required as usize, std::ptr::null_mut());
            }
        }
        let mut support = Vec::with_capacity(n as usize);
        for var in vars.into_iter().take(n as usize) {
            let index = indices.get(&var).or_else(|| {
                if SCIPvarGetStatus(var) == SCIP_Varstatus_SCIP_VARSTATUS_NEGATED {
                    indices.get(&SCIPvarGetNegationVar(var))
                } else {
                    None
                }
            });
            support.push(*index.ok_or_else(error)?);
        }
        support.sort_unstable();
        support.dedup();

        // Ask the handler for the same representation SCIP uses in CIP.
        let mut data = std::ptr::null_mut();
        let mut len = 0;
        let stream = open_memstream(&mut data, &mut len);
        if stream.is_null() {
            return Err(error());
        }
        let rc = SCIPprintCons(scip, cons, stream);
        let closed = fclose(stream);
        if rc != SCIP_Retcode_SCIP_OKAY || closed != 0 || data.is_null() || len == 0 {
            free(data.cast());
            return Err(error());
        }
        let printed =
            String::from_utf8_lossy(std::slice::from_raw_parts(data.cast(), len)).into_owned();
        free(data.cast());
        let prefix = format!("[{handler}] <{name}>:");
        let printed = printed.trim();
        let text = printed
            .strip_prefix(&prefix)
            .unwrap_or(printed)
            .trim()
            .to_owned();
        let count = support.len();
        Ok(Some((
            Constraint {
                name,
                lower: None,
                upper: None,
                terms: Vec::new(),
                expression: None,
                native: Some(NativeRow {
                    handler,
                    text,
                    support,
                }),
            },
            count,
        )))
    }
}
