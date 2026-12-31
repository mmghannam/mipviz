//! Inspect an isolated copy of the exact SCIP build used by the solve worker.
use scip_sys::*;
use serde_json::{Map, Value, json};
use std::ffi::CStr;

unsafe fn string(ptr: *const std::ffi::c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr) }
        .to_string_lossy()
        .into_owned()
}

#[allow(non_upper_case_globals)]
unsafe fn describe(p: *mut SCIP_PARAM, catalog: bool) -> Value {
    // Strings preserve 64-bit bounds through JSON and the browser editor.
    unsafe {
        let (kind, value, range) = match SCIPparamGetType(p) {
            SCIP_ParamType_SCIP_PARAMTYPE_BOOL => (
                "bool",
                if SCIPparamGetBool(p) != 0 {
                    "TRUE"
                } else {
                    "FALSE"
                }
                .to_owned(),
                json!(["TRUE", "FALSE"]),
            ),
            SCIP_ParamType_SCIP_PARAMTYPE_INT => (
                "int",
                SCIPparamGetInt(p).to_string(),
                json!([
                    SCIPparamGetIntMin(p).to_string(),
                    SCIPparamGetIntMax(p).to_string()
                ]),
            ),
            SCIP_ParamType_SCIP_PARAMTYPE_LONGINT => (
                "longint",
                SCIPparamGetLongint(p).to_string(),
                json!([
                    SCIPparamGetLongintMin(p).to_string(),
                    SCIPparamGetLongintMax(p).to_string()
                ]),
            ),
            SCIP_ParamType_SCIP_PARAMTYPE_REAL => (
                "real",
                SCIPparamGetReal(p).to_string(),
                json!([
                    SCIPparamGetRealMin(p).to_string(),
                    SCIPparamGetRealMax(p).to_string()
                ]),
            ),
            SCIP_ParamType_SCIP_PARAMTYPE_CHAR => (
                "char",
                (SCIPparamGetChar(p) as u8 as char).to_string(),
                json!(
                    string(SCIPparamGetCharAllowedValues(p))
                        .chars()
                        .collect::<Vec<_>>()
                ),
            ),
            SCIP_ParamType_SCIP_PARAMTYPE_STRING => {
                ("string", string(SCIPparamGetString(p)), json!([]))
            }
            _ => unreachable!(),
        };
        if !catalog {
            return Value::String(value);
        }
        json!({
            "kind": kind, "value": value, "range": range,
            "description": string(SCIPparamGetDesc(p)),
            "advanced": SCIPparamIsAdvanced(p) != 0
        })
    }
}

/// Empty input returns the catalog. Otherwise return the nondefault values
/// produced by reading this .set file, including interacting emphasis options.
#[unsafe(no_mangle)]
pub extern "C" fn mipviz_scip_parameters(ptr: *const u8, len: usize) -> i32 {
    unsafe {
        let mut scip = std::ptr::null_mut();
        if SCIPcreate(&mut scip) != SCIP_Retcode_SCIP_OKAY {
            super::set_error("Could not initialize SCIP".into());
            return 1;
        }
        SCIPsetMessagehdlrQuiet(scip, 1);
        let result = if SCIPincludeDefaultPlugins(scip) == SCIP_Retcode_SCIP_OKAY {
            super::apply_scip_params(scip, super::read_str(ptr, len))
        } else {
            Err("Could not load SCIP plugins".into())
        };
        if let Err(message) = result {
            SCIPfree(&mut scip);
            super::set_error(message);
            return 1;
        }
        let params = std::slice::from_raw_parts(SCIPgetParams(scip), SCIPgetNParams(scip) as usize);
        let mut out = Map::new();
        for &p in params {
            if len == 0 || SCIPparamIsDefault(p) == 0 {
                out.insert(string(SCIPparamGetName(p)), describe(p, len == 0));
            }
        }
        SCIPfree(&mut scip);
        super::set_result(Value::Object(out).to_string());
        0
    }
}
