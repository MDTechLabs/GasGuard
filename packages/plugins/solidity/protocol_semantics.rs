use analysis_core::plugin::{BaseRule, Finding, Language, RuleMeta, Severity};

/// Conservative protocol-semantic baseline. Findings are emitted only when a
/// source contains both a protocol marker and the unsafe operation marker;
/// ambiguous or unsupported semantics are intentionally left to a future AST
/// adapter instead of being treated as safe.
pub struct ProtocolSemanticsRule;

const META: RuleMeta = RuleMeta {
    id: "SOL-PROTOCOL-BASELINE",
    name: "Protocol semantic safety baseline",
    description: "Evidence-gated checks for token protocol assumptions; full interprocedural and compiler semantic analysis remains explicit.",
    languages: &[Language::Solidity],
    default_severity: Severity::Warning,
};

impl Default for ProtocolSemanticsRule { fn default() -> Self { Self } }

impl BaseRule for ProtocolSemanticsRule {
    fn meta(&self) -> &RuleMeta { &META }

/// Conservative, evidence-gated protocol checks. Ambiguous semantics are not
/// treated as safe; deeper interprocedural analysis belongs in the compiler
/// adapter follow-up.
pub struct ProtocolSemanticsRule;
const META: RuleMeta = RuleMeta {
    id: "SOL-PROTOCOL-BASELINE",
    name: "Protocol semantic safety baseline",
    description: "Evidence-gated checks for token protocol assumptions.",
    languages: &[Language::Solidity],
    default_severity: Severity::Warning,
};
impl Default for ProtocolSemanticsRule { fn default() -> Self { Self } }
impl BaseRule for ProtocolSemanticsRule {
    fn meta(&self) -> &RuleMeta { &META }
    fn analyze(&self, file_path: &str, source: &str) -> Vec<Finding> {
        let mut findings = Vec::new();
        for (line_no, line) in source.lines().enumerate() {
            let lower = line.to_ascii_lowercase();
            let evidence = [
                ("erc777", "ERC-777 hook ordering assumption", "SOL-1504"),
                ("erc4626", "ERC-4626 donation/inflation exposure", "SOL-1503"),
                ("rebasing", "rebasing-token share accounting liability", "SOL-1502"),
                ("decimals", "token decimal normalization mismatch", "SOL-1500"),
            ].iter().find(|(marker, _, _)| lower.contains(marker));
            let unsafe_marker = lower.contains("transferfrom(") || lower.contains("mint(") || lower.contains("burn(")
                || lower.contains("converttoassets") || lower.contains("converttoshares")
                || lower.contains("mul(") || lower.contains("div(") || lower.contains("hook");
            if let Some((_, name, id)) = evidence.filter(|_| unsafe_marker) {
                findings.push(Finding {
                    rule_id: (*id).to_string(),
                    severity: Severity::Warning,
                    message: format!("{}: required unsafe operation evidence is present; verify protocol ordering and accounting assumptions.", name),
                    file: file_path.to_string(),
                    line: (line_no + 1) as u32,
                    column: None,
                    suggestion: Some("Confirm the external token semantics, guard the operation, and add a protocol-specific invariant test.".into()),
                });
            let evidence = [("erc777", "ERC-777 hook ordering assumption", "SOL-1504"), ("erc4626", "ERC-4626 donation/inflation exposure", "SOL-1503"), ("rebasing", "rebasing-token share accounting liability", "SOL-1502"), ("decimals", "token decimal normalization mismatch", "SOL-1500")].iter().find(|(marker, _, _)| lower.contains(marker));
            let unsafe_marker = lower.contains("transferfrom(") || lower.contains("mint(") || lower.contains("burn(") || lower.contains("converttoassets") || lower.contains("converttoshares") || lower.contains("mul(") || lower.contains("div(") || lower.contains("hook");
            if let Some((_, name, id)) = evidence.filter(|_| unsafe_marker) {
                findings.push(Finding { rule_id: (*id).to_string(), severity: Severity::Warning, message: format!("{}: required unsafe operation evidence is present; verify protocol ordering and accounting assumptions.", name), file: file_path.to_string(), line: (line_no + 1) as u32, column: None, suggestion: Some("Confirm external token semantics, guard the operation, and add a protocol-specific invariant test.".into()) });
            }
        }
        findings
    }
}
