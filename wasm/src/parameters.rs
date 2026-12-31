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

use lio_highs::ffi::*;
use std::ffi::{CString, c_char, c_int, c_void};

type Emit = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    *const c_char,
    c_int,
    *const c_char,
    f64,
    f64,
    f64,
    *const c_char,
);
unsafe extern "C" {
    fn mipviz_collect_highs_options(highs: *const c_void, context: *mut c_void, emit: Emit);
}

unsafe extern "C" fn add_highs_option(
    context: *mut c_void,
    name: *const c_char,
    desc: *const c_char,
    advanced: c_int,
    kind: *const c_char,
    number: f64,
    min: f64,
    max: f64,
    text: *const c_char,
) {
    unsafe {
        let options = &mut *context.cast::<Map<String, Value>>();
        let kind = string(kind);
        let (value, range) = match kind.as_str() {
            "bool" => ((number != 0.0).to_string(), json!(["true", "false"])),
            "string" => (string(text), json!([])),
            _ => (
                number.to_string(),
                json!([min.to_string(), max.to_string()]),
            ),
        };
        options.insert(
            string(name),
            json!({
                "kind": kind, "value": value, "range": range,
                "description": string(desc), "advanced": advanced != 0
            }),
        );
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mipviz_highs_parameters(ptr: *const u8, len: usize) -> i32 {
    unsafe {
        let highs = Highs_create();
        if highs.is_null() {
            super::set_error("Could not initialize HiGHS".into());
            return 1;
        }
        Highs_setBoolOptionValue(highs, c"output_flag".as_ptr(), 0);
        let mut options = Map::<String, Value>::new();
        if len == 0 {
            mipviz_collect_highs_options(
                highs,
                std::ptr::from_mut(&mut options).cast(),
                add_highs_option,
            );
            if let Some(threads) = options.get_mut("threads") {
                threads["range"] = json!(["0", "1"]);
                threads["description"] =
                    json!("Browser thread count (0 for automatic, 1 for a single thread)");
            }
            // HiGHS documents some backends that are optional at compile time.
            // Only offer choices accepted by this build.
            for (name, candidates) in [
                ("solver", "choose simplex ipm ipx hipo pdlp"),
                ("mip_lp_solver", "choose simplex ipm ipx hipo"),
                ("mip_ipm_solver", "choose ipm ipx hipo"),
                ("presolve", "choose on off mip"),
                ("parallel", "choose on off"),
                ("run_crossover", "choose on off"),
                ("ranging", "on off"),
            ] {
                if let Some(option) = options.get_mut(name) {
                    let key = CString::new(name).unwrap();
                    let choices: Vec<_> = candidates
                        .split_whitespace()
                        .filter(|s| {
                            let value = CString::new(*s).unwrap();
                            Highs_setStringOptionValue(highs, key.as_ptr(), value.as_ptr()) == 0
                        })
                        .collect();
                    option["kind"] = json!("choice");
                    option["range"] = json!(choices);
                }
            }
        } else if let Err(message) = super::apply_highs_params(highs, super::read_str(ptr, len)) {
            Highs_destroy(highs);
            super::set_error(message);
            return 1;
        }
        Highs_destroy(highs);
        super::set_result(Value::Object(options).to_string());
        0
    }
}
