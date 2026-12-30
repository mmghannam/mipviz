use crate::model::ExprNode;
use scip_sys::*;
use std::collections::{HashMap, HashSet};
use std::ffi::CStr;

/// Copy the expression DAG while the original SCIP problem is alive.
/// Visit children first, preserving repeated factors and shared expressions.
pub(super) unsafe fn extract(
    cons: *mut SCIP_CONS,
    variables: &HashMap<*mut SCIP_VAR, usize>,
) -> Result<(Vec<ExprNode>, usize), String> {
    unsafe {
        let mut stack = vec![(SCIPgetExprNonlinear(cons), false)];
        let mut indices = HashMap::new();
        let mut nodes = Vec::new();
        let mut support = HashSet::new();
        while let Some((expr, visited)) = stack.pop() {
            if indices.contains_key(&expr) {
                continue;
            }
            let n = SCIPexprGetNChildren(expr) as usize;
            let children = SCIPexprGetChildren(expr);
            if !visited && n > 0 {
                stack.push((expr, true));
                stack.extend((0..n).rev().map(|i| (*children.add(i), false)));
                continue;
            }
            let child = |i| indices[&*children.add(i)];
            let op = CStr::from_ptr(SCIPexprhdlrGetName(SCIPexprGetHdlr(expr))).to_string_lossy();
            let node = match op.as_ref() {
                "var" => {
                    let &i = variables
                        .get(&SCIPgetVarExprVar(expr))
                        .ok_or("Unknown expression variable")?;
                    support.insert(i);
                    ExprNode::Var(i)
                }
                "val" => ExprNode::Value(SCIPgetValueExprValue(expr)),
                "sum" => ExprNode::Sum {
                    constant: SCIPgetConstantExprSum(expr),
                    terms: (0..n)
                        .map(|i| (*SCIPgetCoefsExprSum(expr).add(i), child(i)))
                        .collect(),
                },
                "prod" => ExprNode::Product {
                    coefficient: SCIPgetCoefExprProduct(expr),
                    factors: (0..n).map(child).collect(),
                },
                "pow" => ExprNode::Pow {
                    base: child(0),
                    exponent: SCIPgetExponentExprPow(expr),
                },
                "exp" | "log" | "sin" | "cos" | "abs" => ExprNode::Unary {
                    op: op.into_owned(),
                    arg: child(0),
                },
                _ => return Err(format!("Unsupported nonlinear expression: {op}")),
            };
            indices.insert(expr, nodes.len());
            nodes.push(node);
        }
        Ok((nodes, support.len()))
    }
}

/// SCIP 9's transformed CIP writer omits the original problem's offset.
/// CIP reads Scale * (linear objective + Offset), so use the signed scale
/// to put the complete external constant back in the file's units.
pub(super) fn set_cip_offset(path: &std::path::Path, offset: f64) -> Result<(), String> {
    let mut bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let mut pos = 0;
    for line in bytes.split_inclusive(|&byte| byte == b'\n') {
        if line.starts_with(b"  Sense ") {
            let start = pos + line.len();
            let next = &bytes[start..];
            let len = if next.starts_with(b"  Offset ") {
                next.iter()
                    .position(|&b| b == b'\n')
                    .ok_or("Incomplete CIP offset")?
                    + 1
            } else {
                0
            };
            bytes.splice(
                start..start + len,
                format!("  Offset           : {offset:+}\n").bytes(),
            );
            return std::fs::write(path, bytes).map_err(|e| e.to_string());
        }
        pos += line.len();
    }
    Err("CIP objective header not found".into())
}
