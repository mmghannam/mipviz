use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelResponse {
    pub name: String,
    pub obj_sense: String,
    pub obj_offset: f64,
    pub stats: Stats,
    pub variables: Vec<Variable>,
    pub constraints: Vec<Constraint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parse_time_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presolve: Option<PresolveInfo>,
    /// Original constraint names linked by SCIP, aligned with constraints.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_constraint_names: Option<Vec<Option<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_variable_names: Option<Vec<Option<String>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresolveInfo {
    pub format: String,
    pub optimum: Option<f64>,
    /// Original variables absent from the active model, with a value if fixed.
    pub eliminated: Vec<(usize, Option<f64>)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stats {
    pub num_vars: usize,
    pub num_constraints: usize,
    pub num_nonzeros: usize,
    pub num_continuous: usize,
    pub num_integer: usize,
    pub num_binary: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Variable {
    pub name: String,
    pub var_type: VarType,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
    pub obj: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ExprNode {
    Var(usize),
    Value(f64),
    Sum { constant: f64, terms: Vec<(f64, usize)> },
    Product { coefficient: f64, factors: Vec<usize> },
    Pow { base: usize, exponent: f64 },
    Unary { op: String, arg: usize },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeRow {
    pub handler: String,
    pub text: String,
    pub support: Vec<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Constraint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native: Option<NativeRow>,
    /// Child indices refer to earlier nodes. The last node is the root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<Vec<ExprNode>>,
    pub name: String,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
    pub terms: Vec<Term>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Term {
    pub var_index: usize,
    pub var_name: String,
    pub var_type: VarType,
    pub coeff: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VarType {
    Continuous,
    Integer,
    Binary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresolveReductionItem {
    pub reduction_type: String,
    pub col: i32,
    pub row: i32,
    pub value: f64,
    pub source: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReductionsResponse {
    pub reductions: Vec<PresolveReductionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LpSolutionResponse {
    pub status: String,
    pub objective_value: f64,
    pub col_values: Vec<f64>,
    pub row_values: Vec<f64>,
    pub dual_values: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliqueEntry {
    pub col: usize,
    pub val: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub var_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub var_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliqueVariable {
    pub name: String,
    pub var_type: VarType,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
    pub obj: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliqueResponse {
    pub cliques: Vec<Vec<CliqueEntry>>,
    pub variables: Vec<CliqueVariable>,
    pub num_cliques: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Clique {
    pub id: usize,
    pub is_equation: bool,
    pub members: Vec<CliqueEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImplicationEntry {
    pub from_var_name: String,
    pub from_var_index: usize,
    pub from_value: bool,
    pub to_var_name: String,
    pub to_var_index: usize,
    pub bound_type: String,
    pub bound_value: f64,
    /// `"probing"` for a conditional binary implication
    /// (`x_from = from_value => x_to <=/>= bound_value`), or
    /// `"variable_bound"` for an unconditional VUB/VLB relation
    /// (`x_to <=/>= coefficient * x_from + constant`).
    #[serde(default = "default_implication_kind")]
    pub kind: String,
    /// Multiplier on the binary variable (variable-bound implications only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coefficient: Option<f64>,
    /// Additive constant (variable-bound implications only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub constant: Option<f64>,
}

fn default_implication_kind() -> String {
    "probing".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliquesImplicationsResponse {
    pub solver: String,
    pub num_cliques: usize,
    pub num_implications: usize,
    pub cliques: Vec<Clique>,
    pub implications: Vec<ImplicationEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymmetryResponse {
    pub num_generators: i32,
    pub num_permvars: i32,
    pub num_components: i32,
    pub log10_group_size: f64,
    pub bin_var_affected: bool,
    pub components: Vec<SymmetryComponent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymmetryComponent {
    pub id: usize,
    pub var_indices: Vec<usize>,
    pub var_names: Vec<String>,
}

/// Convert f64 to Option<f64>, mapping infinities and near-infinities to None.
/// SCIP uses 1e20 as its default infinity, so treat |v| >= 1e20 as infinite.
pub fn finite_or_none(v: f64) -> Option<f64> {
    if v.is_finite() && v.abs() < 1e20 { Some(v) } else { None }
}
