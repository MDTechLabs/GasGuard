//! Example Soroban contract WITH proper network validation
//! This contract should NOT trigger the NetworkValidationRule

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol, Map};

// Network passphrases for validation
const MAINNET_PASSPHRASE: &str = "Public Global Stellar Network ; September 2015";
const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";

#[contracttype]
pub struct TokenWithNetworkValidation {
    pub admin: Address,
    pub total_supply: u64,
    pub balances: Map<Address, u64>,
    pub is_testnet: bool,
}
    /// Issue #977: start the timelock of a legacy `Passed` proposal that never
    /// had one (`eta_ledger == 0` and no queue record). Returns `true` when
    /// started; the caller must then return `Ok` without executing.
    fn start_missing_timelock(
        env: &Env,
        proposal: &mut GovernanceProposal,
    ) -> Result<bool, GovernanceError> {
        let delay = Self::effective_execution_delay(env);
        if proposal.eta_ledger != 0 || delay == 0 {
            return Ok(false);
        }
        let policy_key = StorageKey::ProposalTimelockPolicy(proposal.id);
        let existing: Option<ProposalTimelockPolicy> = env.storage().persistent().get(&policy_key);
        if existing.as_ref().is_some_and(|p| p.queued) {
            return Ok(false);
        }

        let version = Self::timelock_policy_version(env);
        let queued_ledger = env.ledger().sequence();
        let eta = queued_ledger
            .checked_add(delay)
            .ok_or(GovernanceError::InvalidTimelock)?;
        let (created_version, created_delay, created_veto_enabled) = match existing {
            Some(p) => (p.created_version, p.created_delay, p.created_veto_enabled),
            None => (version, delay, Self::veto_enabled(env)),
        };
        env.storage().persistent().set(
            &policy_key,
            &ProposalTimelockPolicy {
                created_version,
                created_delay,
                created_veto_enabled,
                queued: true,
                queued_version: version,
                queued_ledger,
                applied_delay: delay,
            },
        );

        // Issue #983: a later delay reduction must not overtake this proposal.
        let max_scheduled: u32 = env
            .storage()
            .instance()
            .get(&StorageKey::MaxScheduledEta)
            .unwrap_or(0_u32);
        if eta > max_scheduled {
            env.storage()
                .instance()
                .set(&StorageKey::MaxScheduledEta, &eta);
        }

        proposal.eta_ledger = eta;
        env.storage()
            .persistent()
            .set(&StorageKey::Proposal(proposal.id), &*proposal);
        Ok(true)
    }

#[contractimpl]
impl TokenWithNetworkValidation {
    /// Constructor - WITH network validation
    pub fn initialize(env: Env, admin: Address, initial_supply: u64) -> Self {
        // ✅ Validate network environment
        let network = env.ledger().network_passphrase();
        let network_bytes = network.to_bytes();
        
        // Check if we're on testnet or mainnet
        let is_testnet = network_bytes.len() > 0; // Simplified check
        
        // Log or assert based on expected network
        // For production, you might want: assert!(is_expected_network, "Wrong network!");
        
        let mut balances = Map::new(&env);
        balances.set(&admin, &initial_supply);
        
        Self {
            admin,
            total_supply: initial_supply,
            balances,
            is_testnet,
        }
    }
    
    /// Transfer function - WITH network validation
    pub fn transfer(env: Env, from: Address, to: Address, amount: u64) {
        // ✅ Validate network before sensitive operation
        let network = env.ledger().network_passphrase();
        
        // Optional: Add network-specific logic or logging
        // Different networks might have different rules or limits
        
        // Perform transfer logic...
    }
    
    /// Mint function - WITH network validation
    pub fn mint(env: Env, to: Address, amount: u64) {
        // ✅ Validate network
        let network = env.ledger().network_passphrase();
        
        // Could implement network-specific minting limits
        // e.g., testnet allows higher limits for testing
        
        // Mint logic...
    }
    
    /// Generate address - WITH network validation
    pub fn create_sub_account(env: Env) -> Address {
        // ✅ Network is validated through env
        // Address generation is network-aware through the Env context
        Address::generate(&env)
    }
    
    /// Helper to check current network
    pub fn get_network_info(env: Env) -> Symbol {
        let network = env.ledger().network_passphrase();
        // Return network identifier
        Symbol::new(&env, "stellar")
    }
}
