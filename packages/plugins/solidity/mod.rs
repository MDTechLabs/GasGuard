pub mod rules;

pub mod protocol_semantics;
pub use rules::{RedundantSloadRule, StringStorageRule, UnusedCodeRule};
pub use protocol_semantics::ProtocolSemanticsRule;

/// Register all Solidity rules into a registry with default config.
pub fn register_all(registry: &mut analysis_core::plugin::PluginRegistry) -> Result<(), String> {
    registry.register_default(Box::new(StringStorageRule::default()))?;
    registry.register_default(Box::new(RedundantSloadRule::default()))?;
    registry.register_default(Box::new(UnusedCodeRule::default()))?;
    registry.register_default(Box::new(ProtocolSemanticsRule::default()))?;
    Ok(())
}
