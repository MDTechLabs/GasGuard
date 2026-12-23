import {
  Analyzer,
  BaseAnalyzer,
  Language,
  Rule,
  AnalysisResult,
  AnalyzerConfig,
  Finding,
  Severity,
} from "../core/analyzer-interface";
import { detectStorageSlotCollisions } from "../../../rules/security/storage-layout/detect-storage-slot-collisions";
import { detectMissingImmutable } from "../../../rules/optimization/storage/detect-missing-immutable";
import { detectMissingCustomErrors } from "../../../rules/optimization/errors/detect-missing-custom-errors";
import { detectEtherAccountingAssumptions } from "./ether-accounting-detector";
import { detectUncheckedApproveReturns } from "./erc20-approve-return-detector";
import { detectAllowanceAdjustmentRisks } from "./allowance-adjustment-detector";
import { detectFeeOnTransferAccounting } from "./fee-on-transfer-detector";
import { detectMissingZeroAddressChecks } from "./zero-address-config-detector";
import { detectTimelockUpgradeBypass } from "./timelock-upgrade-bypass-detector";
import { detectBeaconProxyHazards } from "./beacon-proxy-hazard-detector";
import { detectTokenTransferWrapperReturns } from "./token-transfer-wrapper-detector";
import { detectUnsafeErc721SafeTransferCallbacks } from "./erc721-safe-transfer-callback-detector";
import { detectSpotPriceCollateralDependence } from "./spot-price-collateral-detector";
import {
  SECURITY_DETECTOR_RULES,
  runSecurityDetectors,
} from "./security-detector-pipeline";
import {
  analyzeSignatureSecurity,
  ExpectedSignerType,
  SIGNATURE_SECURITY_RULES,
} from "./signature-security";

const APPROVE_RETURN_MESSAGES: Record<string, (callSite: string) => string> = {
  "discarded-return": (call) =>
    `The return value of '${call}' is not checked: a token that returns false leaves the allowance unset without any error.`,
  "assumes-bool-return": (call) =>
    `'${call}' assumes the token returns a bool: tokens that return no data (for example USDT) make this call revert.`,
  "unchecked-low-level-call": (call) =>
    `The success flag of the low-level approve call '${call}' is never checked.`,
  "returndata-ignored": (call) =>
    `The low-level approve call '${call}' checks success but ignores returndata, so a token that returns false is treated as approved.`,
  "decode-without-length-check": (call) =>
    `The low-level approve call '${call}' decodes a bool without tolerating empty returndata, so no-return tokens revert and malformed returndata is not handled.`,
  "wrapper-unavailable": (call) =>
    `'${call}' relies on a safe-approval wrapper whose implementation is not available in the analyzed source, so its no-return and false-return handling is unverified.`,
};

const ALLOWANCE_ADJUSTMENT_MESSAGES: Record<
  string,
  (callSite: string) => string
> = {
  "unchecked-adjust-call": (call) =>
    `The result of '${call}' is not checked: a token that returns false, or implements the helper differently, leaves the allowance unchanged silently.`,
  "nonstandard-adjust-method": (call) =>
    `'${call}' relies on increaseAllowance/decreaseAllowance, which are not part of ERC-20 and are missing from many tokens and from OpenZeppelin 5.x.`,
  "read-modify-write-approve": (call) =>
    `'${call}' reads an allowance and writes it back with approve in separate calls, so a spender can front-run and use both the old and the new allowance.`,
  "unchecked-decrease-underflow": (stmt) =>
    `'${stmt}' subtracts from an allowance without a guard under unchecked arithmetic, so an excessive decrease wraps to a huge allowance.`,
  "saturating-decrease": (stmt) =>
    `'${stmt}' silently clamps an excessive allowance decrease to zero instead of reverting.`,
};

const FEE_ON_TRANSFER_POLICY_TEXT: Record<string, string> = {
  "claimed-support":
    "The contract claims fee-on-transfer support, but this path does not deliver it.",
  unspecified:
    "The contract states no fee-on-transfer policy, so this looks like an accidental assumption.",
};

export class SolidityAnalyzer extends BaseAnalyzer implements Analyzer {
  private rules: Rule[] = [
    ...SECURITY_DETECTOR_RULES,
    {
      id: "sol-001",
      name: "Inefficient Loop",
      description:
        "Detects loops that could be optimized to reduce gas consumption",
      severity: Severity.HIGH,
      category: "gas-optimization",
      enabled: true,
      tags: ["loops", "gas", "performance"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-001",
      estimatedGasImpact: {
        min: 100,
        max: 5000,
        typical: 1000,
      },
    },
    {
      id: "sol-002",
      name: "Use of storage when memory would suffice",
      description: "Detects unnecessary use of storage variables",
      severity: Severity.HIGH,
      category: "gas-optimization",
      enabled: true,
      tags: ["storage", "memory", "gas"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-002",
      estimatedGasImpact: {
        min: 2000,
        max: 20000,
        typical: 5000,
      },
    },
    {
      id: "sol-003",
      name: "Uncached array length in loop",
      description: "Array length should be cached outside of loop to save gas",
      severity: Severity.MEDIUM,
      category: "gas-optimization",
      enabled: true,
      tags: ["loops", "arrays", "gas"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-003",
      estimatedGasImpact: {
        min: 50,
        max: 500,
        typical: 200,
      },
    },
    {
      id: "sol-004",
      name: "Use of ++ operator instead of ++i",
      description: "Using ++i is more gas efficient than i++",
      severity: Severity.LOW,
      category: "gas-optimization",
      enabled: true,
      tags: ["operators", "gas"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-004",
      estimatedGasImpact: {
        min: 5,
        max: 20,
        typical: 10,
      },
    },
    {
      id: "sol-006",
      name: "Missing Reentrancy Guard",
      description:
        "Functions that transfer ETH or tokens should have reentrancy guards",
      severity: Severity.CRITICAL,
      category: "security",
      enabled: true,
      tags: ["security", "reentrancy", "vulnerability"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-006",
    },
    {
      id: "sol-007",
      name: "Insecure Fallback Function",
      description:
        "Fallback/default handlers should reject unknown calls or enforce strict validation",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "fallback", "receive", "validation"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-007",
    },
    {
      id: "sol-009",
      name: "Missing Timelock For Sensitive Operations",
      description:
        "Critical operations should be scheduled and executed only after a mandatory delay",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "timelock", "governance", "delay", "authorization"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-009",
    },
    {
      id: "sol-008",
      name: "Unsafe External Call",
      description:
        "Detects external calls with unchecked return values, dangerous delegatecall usage, or Checks-Effects-Interactions (CEI) pattern violations",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: [
        "security",
        "external-calls",
        "return-value",
        "cei",
        "delegatecall",
      ],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-008",
    },
    {
      id: "sol-010",
      name: "Expensive String Operations",
      description:
        "Detects expensive string operations like concatenation that are gas inefficient on-chain",
      severity: Severity.MEDIUM,
      category: "gas-optimization",
      enabled: true,
      tags: ["strings", "gas", "optimization"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-010",
      estimatedGasImpact: {
        min: 100,
        max: 10000,
        typical: 500,
      },
    },
    {
      id: "sol-011",
      name: "Nested Loop Gas Risk",
      description:
        "Detects nested loops which may cause excessive gas consumption",
      severity: Severity.HIGH,
      category: "gas-optimization",
      enabled: true,
      tags: ["loops", "gas", "nested"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-011",
      estimatedGasImpact: {
        min: 500,
        max: 50000,
        typical: 2000,
      },
    },
    {
      id: "sol-013",
      name: "Unsafe Timestamp Dependency",
      description:
        "Detects use of block.timestamp or now in control flow and warns when critical logic depends on manipulable timestamps.",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "timestamp", "blockchain", "time-dependency"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-013",
    },
    {
      id: "sol-014",
      name: "Insecure tx.origin Authentication",
      description:
        "Detects tx.origin usage in authentication or authorization checks and suggests using msg.sender instead.",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "authentication", "tx-origin", "msg-sender"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-014",
    },
    {
      id: "sol-012",
      name: "Missing Event Emission",
      description: "Detects state-changing functions that do not emit events",
      severity: Severity.LOW,
      category: "auditability",
      enabled: true,
      tags: ["events", "auditability", "transparency"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-012",
    },
    {
      id: "sol-015",
      name: "Dead Code Paths",
      description:
        "Identifies unreachable code paths that increase maintenance complexity and may indicate logic errors",
      severity: Severity.MEDIUM,
      category: "maintainability",
      enabled: true,
      tags: ["dead-code", "maintainability", "unreachable"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-015",
    },
    {
      id: "sol-016",
      name: "Storage Slot Collision",
      description:
        "Detects potential storage layout conflicts that could corrupt upgradeable contracts",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "upgradeable", "storage", "collision"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-016",
    },
    {
      id: "sol-017",
      name: "Missing Immutable Variables",
      description:
        "Detects state variables that are only assigned in the constructor and could benefit from the immutable keyword",
      severity: Severity.MEDIUM,
      category: "gas-optimization",
      enabled: true,
      tags: ["storage", "immutable", "gas", "constructor"],
      estimatedGasImpact: {
        min: 200,
        max: 2000,
        typical: 500,
      },
      documentationUrl: "https://docs.gasguard.dev/rules/sol-017",
    },
    {
      id: "sol-018",
      name: "Missing Custom Errors",
      description:
        "Detects revert strings that could be replaced with custom errors for gas efficiency",
      severity: Severity.MEDIUM,
      category: "gas-optimization",
      enabled: true,
      tags: ["errors", "revert", "gas", "deployment"],
      estimatedGasImpact: {
        min: 50,
        max: 500,
        typical: 150,
      },
      documentationUrl: "https://docs.gasguard.dev/rules/sol-018",
    },
    {
      id: "sol-019",
      name: "Exact Ether Balance Accounting",
      description:
        "Detects revert/assert guards that require contract Ether balance to exactly equal tracked native-asset accounting",
      severity: Severity.MEDIUM,
      category: "security",
      enabled: true,
      tags: [
        "security",
        "ether",
        "accounting",
        "forced-balance",
        "denial-of-service",
      ],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-019",
    },
    {
      id: "sol-023",
      name: "Unchecked ERC-20 approve Return Value",
      description:
        "Detects typed and low-level ERC-20 approve calls that ignore the return value or assume every token returns a bool",
      severity: Severity.MEDIUM,
      category: "security",
      enabled: true,
      tags: [
        "security",
        "erc20",
        "approve",
        "return-value",
        "token-compatibility",
      ],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-023",
    },
    {
      id: "sol-024",
      name: "Unsafe Allowance Adjustment Assumptions",
      description:
        "Detects unchecked or non-standard increaseAllowance/decreaseAllowance calls, non-atomic read-modify-write approvals, and unsafe custom decrease implementations",
      severity: Severity.MEDIUM,
      category: "security",
      enabled: true,
      tags: [
        "security",
        "erc20",
        "allowance",
        "race-condition",
        "token-compatibility",
      ],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-024",
    },
    {
      id: "sol-025",
      name: "Fee-on-Transfer Accounting Assumption",
      description:
        "Detects deposit, liquidity, staking, swap, and withdrawal flows that credit the requested token amount without measuring the balance actually received",
      severity: Severity.MEDIUM,
      category: "security",
      enabled: true,
      tags: ["security", "erc20", "fee-on-transfer", "accounting", "vault"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-025",
    },
    {
      id: "sol-026",
      name: "Missing Zero-Address Check in Critical Configuration",
      description:
        "Detects constructors, initializers, setters, and factories that store or forward token, oracle, implementation, or privileged-role addresses without rejecting address(0)",
      severity: Severity.MEDIUM,
      category: "security",
      enabled: true,
      tags: [
        "security",
        "zero-address",
        "configuration",
        "access-control",
        "upgradeability",
      ],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-026",
    },
    {
      id: "sol-027",
      name: "Timelock Upgrade Administration Bypass",
      description:
        "Detects direct owner/admin upgrade functions, emergency upgrade bypasses, and unbounded delay setters that bypass timelock governance delays",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "upgradeability", "timelock", "governance", "proxy"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-027",
    },
    {
      id: "sol-028",
      name: "Beacon Proxy Initialization and Upgrade Hazards",
      description:
        "Detects uninitialized beacon proxy deployment, unvalidated beacon addresses, unprotected beacon upgrades, and missing initializer disables",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: [
        "security",
        "beacon-proxy",
        "upgradeability",
        "initialization",
        "proxy",
      ],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-028",
    },
    {
      id: "sol-029",
      name: "Non-standard Token Return Behavior in Transfer Wrappers",
      description:
        "Detects high-level transfer calls assuming bool returns, unchecked transfer return values, and flawed low-level transfer wrappers",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "erc20", "tokens", "transfer", "safe-erc20"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-029",
    },
    {
      id: "sol-030",
      name: "Unsafe ERC-721 Safe-Transfer Callback Assumptions",
      description:
        "Detects state updates after callback-capable ERC-721 transfers and unauthenticated stateful onERC721Received callbacks",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "erc721", "callback", "reentrancy"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-030",
    },
    {
      id: "sol-031",
      name: "Spot-Price Dependence in Collateral-Sensitive Operations",
      description:
        "Detects collateral valuation, borrowing, liquidation, and vault share pricing flows that rely on flash-loan-manipulable spot prices (AMM reserves, slot0, pool balances, or instant DEX quotes) without TWAP or oracle deviation guards",
      severity: Severity.CRITICAL,
      category: "security",
      enabled: true,
      tags: ["security", "oracle", "spot-price", "flash-loan", "collateral"],
      documentationUrl: "https://docs.gasguard.dev/rules/sol-031",
    },
    {
      id: SIGNATURE_SECURITY_RULES.CACHED_DOMAIN_SEPARATOR,
      name: "Stale Cached EIP-712 Domain Separator",
      description:
        "Detects cached domain separators that are not refreshed when the chain ID changes.",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "eip712", "chain-id", "signatures"],
      documentationUrl:
        "https://docs.gasguard.dev/rules/signature-authorization",
    },
    {
      id: SIGNATURE_SECURITY_RULES.INCOMPLETE_STRUCT_HASH,
      name: "Incomplete EIP-712 Struct Hash",
      description:
        "Detects omitted EIP-712 type fields and ambiguous packed hashing of dynamic fields.",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "eip712", "struct-hash", "signatures"],
      documentationUrl:
        "https://docs.gasguard.dev/rules/signature-authorization",
    },
    {
      id: SIGNATURE_SECURITY_RULES.WEAK_MESSAGE_SIGNING,
      name: "Weakly Domain-Bound Message Signature",
      description:
        "Detects personal_sign or raw ecrecover authorization without a recognized EIP-712 domain.",
      severity: Severity.HIGH,
      category: "security",
      enabled: true,
      tags: ["security", "personal-sign", "eth-sign", "signatures"],
      documentationUrl:
        "https://docs.gasguard.dev/rules/signature-authorization",
    },
    {
      id: SIGNATURE_SECURITY_RULES.ERC1271_COMPATIBILITY,
      name: "Missing ERC-1271 Signature Validation",
      description:
        "When contract signers are expected, detects authorization paths that only use ECDSA recovery.",
      severity: Severity.MEDIUM,
      category: "security",
      enabled: true,
      tags: ["security", "erc-1271", "smart-wallet", "signatures"],
      documentationUrl:
        "https://docs.gasguard.dev/rules/signature-authorization",
    },
    { id: SIGNATURE_SECURITY_RULES.ERC1271_FALLBACK, name: "Unchecked ERC-1271 Validation Fallback", description: "Detects contract-signature authorization paths without a visible ERC-1271 magic-value check.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "erc-1271", "signatures"], documentationUrl: "https://docs.gasguard.dev/rules/sol-031" },
    { id: SIGNATURE_SECURITY_RULES.CROSS_INSTANCE_PERMIT, name: "Cross-Instance Permit Replay", description: "Detects typed permit paths without a visible verifying-contract domain binding.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "eip712", "permit", "replay"], documentationUrl: "https://docs.gasguard.dev/rules/sol-032" },
    { id: SIGNATURE_SECURITY_RULES.NONCE_REUSE, name: "Nonce Reuse Across Authorization Flows", description: "Detects signature-verifying authorization functions that consume the same nonce mapping.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "nonce", "signatures", "replay"], documentationUrl: "https://docs.gasguard.dev/rules/sol-033" },
    { id: SIGNATURE_SECURITY_RULES.EARLY_DEADLINE_CHECK, name: "Deadline Guard After State Effects", description: "Detects visible state writes or external calls before deadline guards.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "deadline", "state-ordering"], documentationUrl: "https://docs.gasguard.dev/rules/sol-034" },
    { id: SIGNATURE_SECURITY_RULES.NONCE_DESYNCHRONIZATION, name: "Cross-Function Nonce Desynchronization", description: "Detects signature paths that read a nonce without consuming it while another function mutates the same nonce mapping.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "nonce", "replay"], documentationUrl: "https://docs.gasguard.dev/rules/sol-038" },
    { id: SIGNATURE_SECURITY_RULES.TX_ORIGIN_AUTH, name: "tx.origin Across Authorization Boundaries", description: "Detects tx.origin authorization combined with an external-call boundary.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "authorization", "phishing"], documentationUrl: "https://docs.gasguard.dev/rules/sol-039" },
    { id: SIGNATURE_SECURITY_RULES.PUBLIC_LIBRARY_AUTH, name: "Authorization in Public Library Entry Points", description: "Detects public library functions with authorization checks and state writes.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "library", "authorization"], documentationUrl: "https://docs.gasguard.dev/rules/sol-040" },
    { id: SIGNATURE_SECURITY_RULES.CALLBACK_AUTH, name: "Callback Missing Initiator Binding", description: "Detects recognized callback handlers that use msg.sender without a visible trusted caller or initiator binding.", severity: Severity.HIGH, category: "security", enabled: true, tags: ["security", "callback", "authorization"], documentationUrl: "https://docs.gasguard.dev/rules/sol-041" },
  ];

  getName(): string;

  getName(): string {
    return "SolidityAnalyzer";
  }

  getVersion(): string {
    return "1.0.0";
  }

  supportsLanguage(language: Language | string): boolean {
    return (
      language === Language.SOLIDITY ||
      language === "solidity" ||
      language === "sol"
    );
  }

  getSupportedLanguages(): Language[] {
    return [Language.SOLIDITY];
  }

  getRules(): Rule[] {
    return this.rules;
  }

  async analyze(
    code: string,
    filePath: string,
    config?: AnalyzerConfig,
  ): Promise<AnalysisResult> {
    const startTime = Date.now();
    const findings: Finding[] = [];
    const errors: Array<{ file: string; message: string; error?: Error }> = [];

    // Ensure analyzer is initialized
    if (!this.initialized) {
      await this.initialize(config);
    }

    // Check if file should be analyzed
    if (!this.shouldAnalyzeFile(filePath, config)) {
      return {
        findings: [],
        filesAnalyzed: 0,
        analysisTime: Date.now() - startTime,
        analyzerVersion: this.getVersion(),
        summary: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
      };
    }

    try {
      // Rule: sol-003 - Uncached array length in loop
      if (this.isRuleEnabled("sol-003", config)) {
        const uncachedArrayLoops = this.detectUncachedArrayLength(code);
        findings.push(
          ...uncachedArrayLoops.map((location) => ({
            ruleId: "sol-003",
            message:
              "Array length is not cached in loop. Cache it to save gas.",
            severity: this.getRuleSeverity("sol-003", config),
            location: {
              file: filePath,
              ...location,
            },
            estimatedGasSavings: 200,
            suggestedFix: {
              description:
                "Cache array length in a local variable before the loop",
              codeSnippet:
                "uint256 length = array.length;\nfor (uint256 i = 0; i < length; ++i) { ... }",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-003",
            },
          })),
        );
      }

      // Rule: sol-004 - Use of i++ instead of ++i
      if (this.isRuleEnabled("sol-004", config)) {
        const inefficientIncrements = this.detectInefficientIncrements(code);
        findings.push(
          ...inefficientIncrements.map((location) => ({
            ruleId: "sol-004",
            message: "Use ++i instead of i++ to save gas",
            severity: this.getRuleSeverity("sol-004", config),
            location: {
              file: filePath,
              ...location,
            },
            estimatedGasSavings: 10,
            suggestedFix: {
              description: "Replace i++ with ++i",
              codeSnippet: "for (uint256 i = 0; i < length; ++i)",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-004",
            },
          })),
        );
      }

      // Rule: sol-005 - Public function that could be external
      if (this.isRuleEnabled("sol-005", config)) {
        const publicFunctions =
          this.detectPublicFunctionsThatCouldBeExternal(code);
        findings.push(
          ...publicFunctions.map((location) => ({
            ruleId: "sol-005",
            message: "Function is public but could be external to save gas",
            severity: this.getRuleSeverity("sol-005", config),
            location: {
              file: filePath,
              ...location,
            },
            estimatedGasSavings: 300,
            suggestedFix: {
              description: "Change function visibility from public to external",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-005",
            },
          })),
        );
      }

      // Rule: sol-006 - Missing Reentrancy Guard
      if (this.isRuleEnabled("sol-006", config)) {
        const missingGuards = this.detectMissingReentrancyGuards(code);
        findings.push(
          ...missingGuards.map((location) => ({
            ruleId: "sol-006",
            message: "Function transfers ETH/tokens but lacks reentrancy guard",
            severity: this.getRuleSeverity("sol-006", config),
            location: {
              file: filePath,
              ...location,
            },
            suggestedFix: {
              description:
                "Add reentrancy guard modifier to prevent reentrancy attacks",
              codeSnippet: "function withdraw() external nonReentrant { ... }",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-006",
            },
          })),
        );
      }

      // Rule: sol-007 - Insecure Fallback Function
      if (this.isRuleEnabled("sol-007", config)) {
        const insecureFallbacks = this.detectInsecureFallbackFunctions(code);
        findings.push(
          ...insecureFallbacks.map((location) => ({
            ruleId: "sol-007",
            message:
              "Fallback/receive handler is permissive or executes sensitive logic without strict validation",
            severity: this.getRuleSeverity("sol-007", config),
            location: {
              file: filePath,
              ...location,
            },
            suggestedFix: {
              description:
                "Keep fallback minimal: reject unknown calls, avoid sensitive logic, and validate accepted ETH transfers",
              codeSnippet:
                'fallback() external payable {\n    revert("Unknown function call");\n}',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-007",
            },
          })),
        );
      }

      // Rule: sol-009 - Missing Timelock For Sensitive Operations
      if (this.isRuleEnabled("sol-009", config)) {
        const missingTimelocks =
          this.detectMissingTimelockForSensitiveOperations(code);
        findings.push(
          ...missingTimelocks.map((location) => ({
            ruleId: "sol-009",
            message: location.message,
            severity: this.getRuleSeverity("sol-009", config),
            location: {
              file: filePath,
              startLine: location.startLine,
              endLine: location.endLine,
            },
            suggestedFix: {
              description:
                "Use a timelock flow: schedule operation, enforce delay with block.timestamp checks, and execute after delay with role-based access control",
              codeSnippet:
                'bytes32 opId = keccak256(data);\npendingOperations[opId] = block.timestamp + TIMELOCK_DELAY;\nemit OperationScheduled(opId, pendingOperations[opId]);\n\nrequire(block.timestamp >= pendingOperations[opId], "Timelock not expired");\nexecuteOperation(opId);\nemit OperationExecuted(opId);',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-009",
            },
          })),
        );
      }

      // Rule: sol-013 - Unsafe Timestamp Dependency
      if (this.isRuleEnabled("sol-013", config)) {
        const timestampDependencies = this.detectTimestampDependencies(code);
        findings.push(
          ...timestampDependencies.map((location) => ({
            ruleId: "sol-013",
            message: location.message,
            severity: this.getRuleSeverity("sol-013", config),
            location: {
              file: filePath,
              startLine: location.startLine,
              endLine: location.endLine,
            },
            suggestedFix: {
              description:
                "Avoid using block.timestamp or now for critical control flow. Use a secure timelock, on-chain delay based on block.number, or an oracle-backed time source.",
              codeSnippet:
                'require(block.timestamp >= unlockTime, "Too early"); // avoid relying on timestamp for security-critical decisions',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-013",
            },
          })),
        );
      }

      // Rule: sol-014 - Insecure tx.origin Authentication
      if (this.isRuleEnabled("sol-014", config)) {
        const txOriginFindings = this.detectTxOriginUsage(code);
        findings.push(
          ...txOriginFindings.map((location) => ({
            ruleId: "sol-014",
            message: location.message,
            severity: this.getRuleSeverity("sol-014", config),
            location: {
              file: filePath,
              startLine: location.startLine,
              endLine: location.endLine,
            },
            suggestedFix: {
              description:
                "Use msg.sender for authentication and authorization checks instead of tx.origin to prevent phishing and contract-based attacks.",
              codeSnippet: 'require(msg.sender == owner, "Unauthorized");',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-014",
            },
          })),
        );
      }

      // Rule: sol-008 - Unsafe External Calls
      if (this.isRuleEnabled("sol-008", config)) {
        const unsafeExternalCalls = this.detectUnsafeExternalCalls(code);
        findings.push(
          ...unsafeExternalCalls.map((loc) => ({
            ruleId: "sol-008",
            message: loc.message,
            severity: this.getRuleSeverity("sol-008", config),
            location: {
              file: filePath,
              startLine: loc.startLine,
              endLine: loc.endLine,
            },
            suggestedFix: {
              description:
                "Validate all external calls: capture and check return values, follow the Checks-Effects-Interactions pattern, and avoid delegatecall to untrusted contracts",
              codeSnippet:
                '// Capture and validate return value\n(bool success, ) = addr.call{value: amount}("");\nrequire(success, "External call failed");\n\n// Follow CEI: update state BEFORE the external call\nbalances[msg.sender] = 0;\n(bool ok, ) = msg.sender.call{value: amount}("");\nrequire(ok, "Transfer failed");',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-008",
            },
          })),
        );
      }

      // Rule: sol-010 - Expensive String Operations
      if (this.isRuleEnabled("sol-010", config)) {
        const expensiveStringOps = this.detectExpensiveStringOperations(code);
        findings.push(
          ...expensiveStringOps.map((location) => ({
            ruleId: "sol-010",
            message:
              "Expensive string operation detected. Consider using bytes instead.",
            severity: this.getRuleSeverity("sol-010", config),
            location: {
              file: filePath,
              ...location,
            },
            estimatedGasSavings: 500,
            suggestedFix: {
              description:
                "Replace string with bytes for gas efficiency, or offload string processing to the client.",
              codeSnippet: 'bytes public data = "0x1234";',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-010",
            },
          })),
        );
      }

      // Rule: sol-011 - Nested Loop Gas Risk
      if (this.isRuleEnabled("sol-011", config)) {
        const nestedLoops = this.detectNestedLoops(code);
        findings.push(
          ...nestedLoops.map((location) => ({
            ruleId: "sol-011",
            message: `Nested loop detected (depth: ${location.depth}). May exceed block gas limits.`,
            severity: this.getRuleSeverity("sol-011", config),
            location: {
              file: filePath,
              startLine: location.startLine,
              endLine: location.endLine,
            },
            estimatedGasSavings: 2000,
            suggestedFix: {
              description:
                "Consider refactoring to reduce loop depth or preprocess data off-chain.",
              codeSnippet: "// Avoid nested loops or limit iteration bounds",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-011",
            },
          })),
        );
      }

      // Rule: sol-012 - Missing Event Emission
      if (this.isRuleEnabled("sol-012", config)) {
        const missingEvents = this.detectMissingEventEmissions(code);
        findings.push(
          ...missingEvents.map((location) => ({
            ruleId: "sol-012",
            message:
              "State-changing function does not emit events. Consider adding events for auditability.",
            severity: this.getRuleSeverity("sol-012", config),
            location: {
              file: filePath,
              ...location,
            },
            suggestedFix: {
              description: "Add event emissions for state changes.",
              codeSnippet:
                "event StateChanged(address indexed user, uint256 amount);\n...\nemit StateChanged(msg.sender, value);",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-012",
            },
          })),
        );
      }

      // Rule: sol-015 - Dead Code Paths
      if (this.isRuleEnabled("sol-015", config)) {
        const deadCodePaths = this.detectDeadCodePaths(code);
        findings.push(
          ...deadCodePaths.map((location) => ({
            ruleId: "sol-015",
            message: location.message,
            severity: this.getRuleSeverity("sol-015", config),
            location: {
              file: filePath,
              startLine: location.startLine,
              endLine: location.endLine,
            },
            suggestedFix: {
              description: location.suggestedFix,
              documentationUrl: "https://docs.gasguard.dev/rules/sol-015",
            },
          })),
        );
      }

      // Rule: sol-016 - Storage Slot Collision
      if (this.isRuleEnabled("sol-016", config)) {
        const collisions = detectStorageSlotCollisions(code);
        if (collisions.detected) {
          findings.push(
            ...collisions.collisions.map((collision) => ({
              ruleId: "sol-016",
              message: collision.reason,
              severity: this.getRuleSeverity("sol-016", config),
              location: {
                file: filePath,
                startLine: collision.line1,
                endLine: collision.line2,
              },
              suggestedFix: {
                description: collisions.suggestion,
                documentationUrl: "https://docs.gasguard.dev/rules/sol-016",
              },
            })),
          );
        }
      }

      // Rule: sol-017 - Missing Immutable Variables
      if (this.isRuleEnabled("sol-017", config)) {
        const missingImmutable = detectMissingImmutable(code);
        if (missingImmutable.detected) {
          findings.push(
            ...missingImmutable.variables.map((variable) => ({
              ruleId: "sol-017",
              message: variable.reason,
              severity: this.getRuleSeverity("sol-017", config),
              location: {
                file: filePath,
                startLine: variable.line,
                endLine: variable.line,
              },
              estimatedGasSavings: 500,
              suggestedFix: {
                description: `Add 'immutable' keyword to variable '${variable.name}'`,
                codeSnippet: `${variable.type} immutable ${variable.name} = <constructor_value>;`,
                documentationUrl: "https://docs.gasguard.dev/rules/sol-017",
              },
            })),
          );
        }
      }

      // Rule: sol-019 - Exact Ether Balance Accounting
      if (this.isRuleEnabled("sol-019", config)) {
        const detection = detectEtherAccountingAssumptions(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.assumptions.map((assumption) => ({
            ruleId: "sol-019",
            message: `Exact Ether balance equality with '${assumption.variable}' can make deposits or withdrawals revert after Ether is forcibly sent to the contract.`,
            severity: this.getRuleSeverity("sol-019", config),
            location: {
              file: filePath,
              startLine: assumption.line,
              endLine: assumption.line,
              startColumn: assumption.startColumn,
              endColumn: assumption.endColumn,
            },
            suggestedFix: {
              description:
                "Do not require the raw contract balance to exactly equal recorded deposits or liabilities. Check that the balance covers liabilities, and handle any surplus explicitly.",
              codeSnippet:
                'require(address(this).balance >= totalLiabilities, "Insolvent");\nuint256 surplus = address(this).balance - totalLiabilities;',
              documentationUrl: "https://docs.gasguard.dev/rules/sol-019",
            },
            metadata: {
              confidence: 0.9,
              confidenceEvidence: [
                "An exact address(this).balance == accounting-variable expression appears directly in require/assert.",
                `The compared identifier '${assumption.variable}' is named like tracked native-asset accounting.`,
              ],
              severityRationale:
                "Forced Ether is not itself a vulnerability; the exact equality guard can block value-bearing operations when raw balance and recorded liabilities diverge.",
              limitation:
                "Source-pattern analysis does not prove that the guard is reachable or that a failing operation causes asset loss.",
            },
          })),
        );
      }

      // Rule: sol-023 - Unchecked ERC-20 approve return value
      if (this.isRuleEnabled("sol-023", config)) {
        const detection = detectUncheckedApproveReturns(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-023",
            message: APPROVE_RETURN_MESSAGES[finding.kind](finding.callSite),
            severity: this.getRuleSeverity("sol-023", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description:
                "Use a vetted safe-approval wrapper (for example OpenZeppelin SafeERC20 forceApprove) or, for low-level calls, require success && (data.length == 0 || abi.decode(data, (bool))). Reset to zero first only for tokens that require it.",
              codeSnippet:
                "using SafeERC20 for IERC20;\ntoken.forceApprove(spender, amount);",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-023",
            },
            metadata: {
              kind: finding.kind,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "ERC-20 tokens disagree on approve(): most return true, some return false instead of reverting, and some (USDT-style) return nothing. Code that assumes one behavior either proceeds without an allowance or becomes unable to use the token, which can strand or block funds in routers and vaults.",
              limitation:
                "Source-pattern analysis: it does not resolve token addresses, inheritance, aliases, assembly calls, calldata built outside the call expression, or wrapper libraries not present in the analyzed source. ERC-721 approve() is excluded heuristically by receiver name.",
            },
          })),
        );
      }

      // Rule: sol-024 - Unsafe allowance adjustment assumptions
      if (this.isRuleEnabled("sol-024", config)) {
        const detection = detectAllowanceAdjustmentRisks(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-024",
            message: ALLOWANCE_ADJUSTMENT_MESSAGES[finding.kind](
              finding.callSite,
            ),
            severity: this.getRuleSeverity("sol-024", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description:
                "Avoid read-modify-write approvals on external tokens. Set the allowance to the exact amount needed (resetting to zero first for tokens that require it, e.g. with SafeERC20.forceApprove) and consume it within the same transaction. In custom allowance code, require the decrease to be <= the current allowance and revert instead of clamping.",
              codeSnippet:
                "token.forceApprove(spender, 0);\ntoken.forceApprove(spender, amount);",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-024",
            },
            metadata: {
              kind: finding.kind,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "Allowance changes made as separate read and write calls can be front-run, and non-standard or custom helpers can silently skip, wrap, or clamp the change; each lets a spender hold more allowance than the owner intended.",
              limitation:
                "Source-pattern analysis: helper behaviour is modelled only from implementations present in the analyzed source and receivers are resolved by declared type within one file. Inheritance, imported implementations, aliases, assembly, and tokens with non-standard allowance semantics (infinite-allowance sentinels, rebasing or permit-only tokens) are not modelled.",
            },
          })),
        );
      }

      // Rule: sol-025 - Fee-on-transfer accounting assumption
      if (this.isRuleEnabled("sol-025", config)) {
        const detection = detectFeeOnTransferAccounting(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-025",
            message:
              finding.kind === "nominal-credit"
                ? `${finding.flow} flow credits the requested amount after '${finding.callSite}' (line ${finding.creditLine}) without measuring the balance received. ${FEE_ON_TRANSFER_POLICY_TEXT[finding.policy]}`
                : `Withdrawal flow forwards the requested amount without measuring what the external contract returned ('${finding.callSite}'). ${FEE_ON_TRANSFER_POLICY_TEXT[finding.policy]}`,
            severity: this.getRuleSeverity("sol-025", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description:
                "Measure the received amount as a balance delta and account with that value, or reject fee-on-transfer tokens explicitly (for example by requiring received == amount, or by listing only vetted tokens) and document the policy. Delta accounting costs two extra balanceOf calls, needs a reentrancy guard because the balance can change mid-call, and does not support rebasing tokens whose balance changes without transfers.",
              codeSnippet:
                "uint256 beforeBalance = token.balanceOf(address(this));\ntoken.safeTransferFrom(msg.sender, address(this), amount);\nuint256 received = token.balanceOf(address(this)) - beforeBalance;\nbalances[msg.sender] += received;",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-025",
            },
            metadata: {
              kind: finding.kind,
              flow: finding.flow,
              policy: finding.policy,
              creditLine: finding.creditLine,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "If a token takes a fee on transfer, crediting the requested amount records more than the contract holds; the shortfall is paid out of other users' funds, which can make the vault, pool, or swap insolvent.",
              limitation:
                "Source-pattern analysis within a single function: it does not follow internal helper calls, inheritance, or imported code, and only considers pulls whose recipient is address(this). Whether a given token charges a fee is not known statically. Policy is inferred from comments, identifiers, and revert strings in the enclosing contract.",
            },
          })),
        );
      }

      // Rule: sol-026 - Missing zero-address checks in critical configuration
      if (this.isRuleEnabled("sol-026", config)) {
        const detection = detectMissingZeroAddressChecks(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-026",
            message: `${finding.entryPoint} '${finding.functionName}' accepts the ${finding.category} address '${finding.parameter}' without rejecting address(0): ${finding.sink}. ${finding.impact}`,
            severity: this.getRuleSeverity("sol-026", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description:
                "Reject address(0) before storing or forwarding the address (a custom error is cheapest). If zero is a deliberate sentinel, document it on the parameter (for example '@param x ... zero disables ...') and handle the zero case explicitly in code.",
              codeSnippet: `if (${finding.parameter} == address(0)) revert ZeroAddress();`,
              documentationUrl: "https://docs.gasguard.dev/rules/sol-026",
            },
            metadata: {
              entryPoint: finding.entryPoint,
              addressCategory: finding.category,
              parameter: finding.parameter,
              restricted: finding.restricted,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              impact: finding.impact,
              severityRationale:
                "Critical addresses control custody, authorization, pricing, or upgrades. A zero value is usually an unrecoverable misconfiguration (locked privileges, bricked token or oracle calls, burned funds), but it requires a deployer or privileged-role mistake rather than an attacker, hence medium severity.",
              limitation:
                "Source-pattern analysis: criticality is inferred from parameter and callee names, only external/public entry points are analyzed, and validation is recognised through comparisons with address(0), isContract/code.length checks, local modifiers and helpers, and base-constructor arguments. Callee implementations outside the analyzed source are not inspected. Zero is treated as a sentinel when a comment above the function documents it or the body branches on it.",
            },
          })),
        );
      }

      // Rule: sol-027 - Timelock upgrade administration bypass
      if (this.isRuleEnabled("sol-027", config)) {
        const detection = detectTimelockUpgradeBypass(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-027",
            message: `${finding.functionName}: ${finding.reason}`,
            severity: this.getRuleSeverity("sol-027", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description: finding.remediation,
              codeSnippet:
                "require(msg.sender == timelock, 'Only timelock can execute upgrade');",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-027",
            },
            metadata: {
              kind: finding.kind,
              functionName: finding.functionName,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "Bypassing timelock delays allows privileged roles or compromised keys to execute immediate, unannounced contract upgrades or logic substitutions without the required community or guardian notice period.",
              limitation:
                "Source-pattern analysis: detects presence of timelock mechanisms or claims alongside direct admin-gated upgrade paths or unbounded delay setters within the analyzed contract scope.",
            },
          })),
        );
      }

      // Rule: sol-028 - Beacon proxy initialization and upgrade hazards
      if (this.isRuleEnabled("sol-028", config)) {
        const detection = detectBeaconProxyHazards(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-028",
            message: `${finding.callableName}: ${finding.reason}`,
            severity: this.getRuleSeverity("sol-028", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description: finding.remediation,
              codeSnippet: "require(beacon.code.length > 0, 'Invalid beacon');",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-028",
            },
            metadata: {
              kind: finding.kind,
              callableName: finding.callableName,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "Beacon proxy deployment and upgrade flaws can allow front-running proxy takeovers or brick all deployed proxies simultaneously when implementation changes are corrupted or unauthenticated.",
              limitation:
                "Source-pattern analysis: checks BeaconProxy instantiations, UpgradeableBeacon definitions, and Initializable constructors within the analyzed codebase.",
            },
          })),
        );
      }

      // Rule: sol-029 - Non-standard token return behavior in transfer wrappers
      if (this.isRuleEnabled("sol-029", config)) {
        const detection = detectTokenTransferWrapperReturns(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-029",
            message: `${finding.callSite}: ${finding.reason}`,
            severity: this.getRuleSeverity("sol-029", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description: finding.remediation,
              codeSnippet: "IERC20(token).safeTransfer(to, amount);",
              documentationUrl: "https://docs.gasguard.dev/rules/sol-029",
            },
            metadata: {
              kind: finding.kind,
              callSite: finding.callSite,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "Non-standard tokens (like USDT or non-reverting tokens) either cause high-level calls to revert when expecting boolean returns or silently fail when returning false, allowing unbacked actions or stuck assets.",
              limitation:
                "Source-pattern analysis: inspects transfer calls and low-level call return handling in transfer wrappers.",
            },
          })),
        );
      }

      // Rule: sol-030 - Unsafe ERC-721 safe-transfer callback assumptions
      if (this.isRuleEnabled("sol-030", config)) {
        const detection = detectUnsafeErc721SafeTransferCallbacks(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-030",
            message: `${finding.functionName}: ERC-721 callback risk (${finding.kind})`,
            severity: this.getRuleSeverity("sol-030", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description:
                "Apply state effects before callback-capable transfers or protect the function with a reentrancy guard; authenticate onERC721Received callers.",
              codeSnippet:
                "require(msg.sender == address(collection), 'unauthorized receiver');",
              documentationUrl:
                "https://docs.gasguard.dev/rules/sol-030",
            },
            metadata: {
              kind: finding.kind,
              functionName: finding.functionName,
              affectedState: finding.affectedState,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "ERC-721 safe transfers and direct receiver callbacks can execute external contract code before state effects complete or without collection authentication.",
              limitation:
                "Source-pattern analysis: callback receivers and transfer call paths are recognized lexically and do not model imported implementations or indirect calls.",
            },
          })),
        );
      }

      // Rule: sol-031 - Spot-price dependence in collateral-sensitive operations
      if (this.isRuleEnabled("sol-031", config)) {
        const detection = detectSpotPriceCollateralDependence(code);
        errors.push(
          ...detection.diagnostics.map((message) => ({
            file: filePath,
            message,
          })),
        );
        findings.push(
          ...detection.findings.map((finding) => ({
            ruleId: "sol-031",
            message: `${finding.functionName}: collateral-sensitive ${finding.operation} depends on manipulable spot price via '${finding.callSite}' (${finding.kind})`,
            severity: this.getRuleSeverity("sol-031", config),
            location: {
              file: filePath,
              startLine: finding.line,
              endLine: finding.line,
              startColumn: finding.startColumn,
              endColumn: finding.endColumn,
            },
            suggestedFix: {
              description:
                "Replace spot-price reads with a manipulation-resistant oracle (e.g., Chainlink latestRoundData with staleness/bounds checks or Uniswap V3 TWAP via observe()), or enforce a strict deviation bound against a reference oracle.",
              codeSnippet:
                "(, int256 answer, , uint256 updatedAt, ) = priceFeed.latestRoundData();\nrequire(answer > 0 && block.timestamp - updatedAt <= MAX_STALENESS, 'stale oracle');",
              documentationUrl:
                "https://docs.gasguard.dev/rules/sol-031",
            },
            metadata: {
              kind: finding.kind,
              operation: finding.operation,
              functionName: finding.functionName,
              callSite: finding.callSite,
              triggeringPath: finding.triggeringPath,
              affectedStateOrCall: finding.affectedStateOrCall,
              confidence: finding.confidence,
              confidenceEvidence: finding.evidence,
              severityRationale:
                "Flash-loan-manipulable spot prices in collateral valuation, borrowing, liquidation, or share pricing allow attackers to inflate collateral or trigger unfair liquidations in a single transaction.",
              limitation:
                "Source-pattern analysis: spot-price sources and same-file/inherited helper calls are recognized lexically; external imported oracle contracts or library implementations not present in the analyzed source are not resolved and must be verified separately.",
            },
          })),
        );
      }

      const signatureConfigErrors =
        this.validateSignatureSecurityConfig(config);
      if (signatureConfigErrors.length > 0) {
        errors.push({
          file: filePath,
          message: `Invalid signatureSecurity configuration: ${signatureConfigErrors.join("; ")}`,
        });
      } else {
        const signatureAnalysis = analyzeSignatureSecurity(
          code,
          this.expectedSignerTypes(config),
        );
        if (signatureAnalysis.diagnostic) {
          errors.push({
            file: filePath,
            message: signatureAnalysis.diagnostic,
          });
        } else {
          findings.push(
            ...signatureAnalysis.findings
              .filter((finding) => this.isRuleEnabled(finding.ruleId, config))
              .map((finding) => ({
                ruleId: finding.ruleId,
                message: finding.message,
                severity: this.getRuleSeverity(finding.ruleId, config),
                location: {
                  file: filePath,
                  startLine: finding.startLine,
                  endLine: finding.endLine,
                },
                suggestedFix: {
                  description: finding.suggestedFix,
                  documentationUrl:
                    "https://docs.gasguard.dev/rules/signature-authorization",
                },
                metadata: {
                  confidence: finding.confidence,
                  evidence: finding.evidence,
                  ...(finding.issueType
                    ? { issueType: finding.issueType }
                    : {}),
                },
              })),
          );
        }
      }
    } catch (error) {
      errors.push({
        file: filePath,
        message: error instanceof Error ? error.message : String(error),
        error: error instanceof Error ? error : undefined,
      });
    }

    const securityDetectors = runSecurityDetectors(code, filePath, {
      isEnabled: (ruleId) => this.isRuleEnabled(ruleId, config),
      severityOverride: (ruleId) => {
        const ruleConfig = (config || this.config).rules?.[ruleId];
        return typeof ruleConfig === "object" ? ruleConfig.severity : undefined;
      },
    });
    findings.push(...securityDetectors.findings);
    errors.push(...securityDetectors.errors);

    const analysisTime = Date.now() - startTime;

    return {
      findings,
      filesAnalyzed: 1,
      analysisTime,
      analyzerVersion: this.getVersion(),
      summary: this.calculateSummary(findings),
      totalEstimatedGasSavings: this.calculateTotalGasSavings(findings),
      errors: errors.length > 0 ? errors : undefined,
    };
  }

  private isRuleEnabled(ruleId: string, config?: AnalyzerConfig): boolean {
    const cfg = config || this.config;

    if (!cfg.rules || !(ruleId in cfg.rules)) {
      // Use default enabled state from rule definition
      const rule = this.getRule(ruleId);
      return rule?.enabled ?? true;
    }

    const ruleConfig = cfg.rules[ruleId];

    if (typeof ruleConfig === "boolean") {
      return ruleConfig;
    }

    return ruleConfig.enabled ?? true;
  }

  private getRuleSeverity(ruleId: string, config?: AnalyzerConfig): Severity {
    const cfg = config || this.config;
    const rule = this.getRule(ruleId);

    if (!rule) {
      return Severity.MEDIUM;
    }

    if (cfg.rules && ruleId in cfg.rules) {
      const ruleConfig = cfg.rules[ruleId];
      if (typeof ruleConfig === "object" && ruleConfig.severity) {
        return ruleConfig.severity;
      }
    }

    return rule.severity;
  }

  private validateSignatureSecurityConfig(config?: AnalyzerConfig): string[] {
    const effective = config ?? this.config;
    const errors: string[] = [];
    const validateExpectedTypes = (value: unknown, path: string) => {
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        value.some((entry) => entry !== "eoa" && entry !== "contract")
      ) {
        errors.push(
          `${path} must be a non-empty array containing only "eoa" and/or "contract"`,
        );
      }
    };
    const projectOptions = effective.options?.signatureSecurity;
    if (projectOptions !== undefined) {
      if (
        projectOptions === null ||
        typeof projectOptions !== "object" ||
        Array.isArray(projectOptions)
      ) {
        errors.push("options.signatureSecurity must be an object");
      } else if ("expectedSignerTypes" in projectOptions) {
        validateExpectedTypes(
          projectOptions.expectedSignerTypes,
          "options.signatureSecurity.expectedSignerTypes",
        );
      }
    }

    const erc1271Config =
      effective.rules?.[SIGNATURE_SECURITY_RULES.ERC1271_COMPATIBILITY];
    const ruleOptions =
      erc1271Config && typeof erc1271Config === "object"
        ? erc1271Config.options
        : undefined;
    if (ruleOptions && "expectedSignerTypes" in ruleOptions) {
      validateExpectedTypes(
        ruleOptions.expectedSignerTypes,
        `rules.${SIGNATURE_SECURITY_RULES.ERC1271_COMPATIBILITY}.options.expectedSignerTypes`,
      );
    }
    return errors;
  }

  private expectedSignerTypes(config?: AnalyzerConfig): ExpectedSignerType[] {
    const effective = config ?? this.config;
    const ruleConfig =
      effective.rules?.[SIGNATURE_SECURITY_RULES.ERC1271_COMPATIBILITY];
    const perRuleOptions =
      typeof ruleConfig === "object" ? ruleConfig.options : undefined;
    const projectOptions = effective.options?.signatureSecurity;
    const configured =
      perRuleOptions?.expectedSignerTypes ??
      (projectOptions && typeof projectOptions === "object"
        ? projectOptions.expectedSignerTypes
        : undefined);
    if (!Array.isArray(configured)) return ["eoa"];
    return configured.filter(
      (entry): entry is ExpectedSignerType =>
        entry === "eoa" || entry === "contract",
    );
  }

  private detectUncachedArrayLength(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    // Simple regex to detect for loops with .length in condition
    const forLoopPattern = /for\s*\([^)]*\.length[^)]*\)/;

    lines.forEach((line, index) => {
      if (forLoopPattern.test(line)) {
        findings.push({
          startLine: index + 1,
          endLine: index + 1,
        });
      }
    });

    return findings;
  }

  private detectInefficientIncrements(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    // Detect i++ in for loops (but not ++i)
    const inefficientIncrementPattern = /\bi\+\+(?!\s*\))/;

    lines.forEach((line, index) => {
      if (line.includes("for") && inefficientIncrementPattern.test(line)) {
        findings.push({
          startLine: index + 1,
          endLine: index + 1,
        });
      }
    });

    return findings;
  }

  private detectPublicFunctionsThatCouldBeExternal(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    // Simple heuristic: public functions that are not called internally
    const publicFunctionPattern = /function\s+\w+\s*\([^)]*\)\s+public/;

    lines.forEach((line, index) => {
      if (publicFunctionPattern.test(line)) {
        findings.push({
          startLine: index + 1,
          endLine: index + 1,
        });
      }
    });

    return findings;
  }

  private detectUnnecessaryStorageUsage(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    // Detect storage variables in function parameters or local variables
    const storagePattern =
      /\b(string|bytes|uint\[\]|address\[\])\s+storage\s+\w+/;

    lines.forEach((line, index) => {
      if (storagePattern.test(line) && !line.includes("function")) {
        findings.push({
          startLine: index + 1,
          endLine: index + 1,
        });
      }
    });

    return findings;
  }

  private detectMissingReentrancyGuards(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    // Pattern to detect functions that transfer ETH or tokens
    const transferPatterns = [
      /\.transfer\s*\(/,
      /\.send\s*\(/,
      /\.call\s*\{.*value.*\}/,
      // Pre-0.5 form, e.g. `msg.sender.call.value(amount)()` (The DAO, 2016).
      /\.call\.value\s*\(/,
      /address\s*\(\s*\w+\s*\)\.call\s*\{.*value.*\}/,
      /payable\s*\(\s*\w+\s*\)\.transfer\s*\(/,
      /payable\s*\(\s*\w+\s*\)\.send\s*\(/,
    ];

    // Pattern to detect reentrancy guard modifiers
    const guardPatterns = [
      /\bnonReentrant\b/,
      /\bnoReentrancy\b/,
      /\breentrancyGuard\b/,
      /\block\b/,
    ];

    // Find all function definitions
    const functionPattern =
      /^\s*function\s+(\w+)\s*\([^}]*\)\s*(\w+)?\s*(\w+)?\s*\{/;

    lines.forEach((line, index) => {
      const functionMatch = line.match(functionPattern);
      if (functionMatch) {
        const functionName = functionMatch[1];
        const functionStartLine = index + 1;

        // Check if function has reentrancy guard
        let hasGuard = false;
        for (
          let i = Math.max(0, index - 5);
          i <= Math.min(lines.length - 1, index + 5);
          i++
        ) {
          const checkLine = lines[i];
          if (guardPatterns.some((pattern) => pattern.test(checkLine))) {
            hasGuard = true;
            break;
          }
        }

        // If no guard, check if function transfers ETH/tokens
        if (!hasGuard) {
          // Look for transfer patterns in the function body
          let braceCount = 0;
          let inFunction = false;

          for (let i = index; i < lines.length; i++) {
            const currentLine = lines[i];
            braceCount += (currentLine.match(/\{/g) || []).length;
            braceCount -= (currentLine.match(/\}/g) || []).length;

            if (braceCount === 1 && !inFunction) {
              inFunction = true;
            }

            if (
              inFunction &&
              transferPatterns.some((pattern) => pattern.test(currentLine))
            ) {
              findings.push({
                startLine: functionStartLine,
                endLine: functionStartLine,
              });
              break;
            }

            if (braceCount === 0 && inFunction) {
              break;
            }
          }
        }
      }
    });

    return findings;
  }

  private detectTimestampDependencies(
    code: string,
  ): Array<{ startLine: number; endLine: number; message: string }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      message: string;
    }> = [];
    const lines = code.split("\n");
    let inBlockComment = false;

    const timestampPattern = /\b(?:block\.timestamp|now)\b/;
    const eventEmissionPattern = /\bemit\b/;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed.startsWith("/*") || trimmed.startsWith("/**")) {
        inBlockComment = true;
      }
      if (inBlockComment) {
        if (trimmed.includes("*/")) {
          inBlockComment = false;
        }
        continue;
      }

      if (trimmed.startsWith("//")) {
        continue;
      }

      if (!timestampPattern.test(line)) {
        continue;
      }

      if (eventEmissionPattern.test(line)) {
        continue;
      }

      findings.push({
        startLine: i + 1,
        endLine: i + 1,
        message:
          "Unsafe reliance on block.timestamp/now detected. Block timestamps are manipulable by miners, so avoid using them for critical control flow.",
      });
    }

    return findings;
  }

  private detectTxOriginUsage(
    code: string,
  ): Array<{ startLine: number; endLine: number; message: string }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      message: string;
    }> = [];
    const lines = code.split("\n");
    let inBlockComment = false;

    const txOriginPattern = /\btx\.origin\b/;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed.startsWith("/*") || trimmed.startsWith("/**")) {
        inBlockComment = true;
      }
      if (inBlockComment) {
        if (trimmed.includes("*/")) {
          inBlockComment = false;
        }
        continue;
      }

      if (trimmed.startsWith("//")) {
        continue;
      }

      // Match the code part only. A trailing comment that mentions tx.origin is not a use.
      const codePart = line.replace(/\/\*.*?\*\//g, " ").replace(/\/\/.*$/, "");
      if (txOriginPattern.test(codePart)) {
        findings.push({
          startLine: i + 1,
          endLine: i + 1,
          message:
            "Insecure tx.origin authentication detected. Use msg.sender instead of tx.origin for authorization checks.",
        });
      }
    }

    return findings;
  }

  private detectInsecureFallbackFunctions(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");
    const fallbackDeclarationPattern =
      /^\s*(fallback|receive)\s*\(\s*\)\s*[^;{]*\{/;

    const hasSensitiveOperation = (body: string): boolean => {
      const sensitivePatterns = [
        /\bdelegatecall\s*\(/,
        /\bcallcode\s*\(/,
        /\bselfdestruct\s*\(/,
        /\.call\s*\{/,
        /\.transfer\s*\(/,
        /\.send\s*\(/,
      ];

      return sensitivePatterns.some((pattern) => pattern.test(body));
    };

    const hasStateMutation = (bodyLines: string[]): boolean => {
      const localDeclarationPattern =
        /^\s*(?:u?int(?:8|16|32|64|128|256)?|address|bool|string|bytes(?:\d+)?|bytes|mapping\s*\(|var|memory|storage)\b/;
      const stateMutationPattern =
        /\b[A-Za-z_]\w*(?:\[[^\]]+\])?\s*(?:\+\+|--|\+=|-=|\*=|\/=|%=|=)\s*[^=]/;

      for (const line of bodyLines) {
        const trimmed = line.trim();
        if (
          !trimmed ||
          trimmed.startsWith("//") ||
          trimmed.startsWith("/*") ||
          trimmed.startsWith("*")
        ) {
          continue;
        }

        if (trimmed.startsWith("emit ")) {
          continue;
        }

        if (localDeclarationPattern.test(trimmed)) {
          continue;
        }

        if (stateMutationPattern.test(trimmed)) {
          return true;
        }
      }

      return false;
    };

    const hasExplicitReject = (body: string): boolean => {
      return (
        /\brevert\s*\(/.test(body) ||
        /\brequire\s*\(\s*false\b/.test(body) ||
        /\bassert\s*\(\s*false\b/.test(body)
      );
    };

    const hasInputValidation = (body: string): boolean => {
      const validationPatterns = [
        /\brequire\s*\([^)]*msg\.(sender|value|data)[^)]*\)/,
        /\bif\s*\([^)]*msg\.(sender|value|data)[^)]*\)\s*\{?\s*revert\s*\(/,
      ];

      return validationPatterns.some((pattern) => pattern.test(body));
    };

    const isOnlyEventsOrNoop = (bodyLines: string[]): boolean => {
      const executable = bodyLines
        .map((line) => line.trim())
        .filter(
          (line) =>
            line &&
            line !== "{" &&
            line !== "}" &&
            !line.startsWith("//") &&
            !line.startsWith("/*") &&
            !line.startsWith("*"),
        );

      if (executable.length === 0) {
        return true;
      }

      return executable.every(
        (line) => line.startsWith("emit ") || line === ";",
      );
    };

    for (let i = 0; i < lines.length; i++) {
      const declarationLine = lines[i];
      const declarationMatch = declarationLine.match(
        fallbackDeclarationPattern,
      );

      if (!declarationMatch) {
        continue;
      }

      const handlerType = declarationMatch[1];
      const startLine = i + 1;
      let braceDepth = 0;
      const bodyLines: string[] = [];
      let started = false;

      for (let j = i; j < lines.length; j++) {
        const currentLine = lines[j];
        const openBraces = (currentLine.match(/\{/g) || []).length;
        const closeBraces = (currentLine.match(/\}/g) || []).length;

        if (openBraces > 0) {
          started = true;
        }

        if (started) {
          bodyLines.push(currentLine);
        }

        braceDepth += openBraces;
        braceDepth -= closeBraces;

        if (started && braceDepth === 0) {
          i = j;
          break;
        }
      }

      const body = bodyLines.join("\n");
      const sensitive = hasSensitiveOperation(body);
      const mutatesState = hasStateMutation(bodyLines);
      const explicitReject = hasExplicitReject(body);
      const validatesInput = hasInputValidation(body);
      const eventsOnly = isOnlyEventsOrNoop(bodyLines);

      const insecureFallback =
        handlerType === "fallback" &&
        !explicitReject &&
        !validatesInput &&
        !eventsOnly;

      const insecureReceive =
        handlerType === "receive" &&
        (sensitive || mutatesState) &&
        !validatesInput;

      if (sensitive || mutatesState || insecureFallback || insecureReceive) {
        findings.push({
          startLine,
          endLine: startLine,
        });
      }
    }

    return findings;
  }

  private detectMissingTimelockForSensitiveOperations(
    code: string,
  ): Array<{ startLine: number; endLine: number; message: string }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      message: string;
    }> = [];
    const lines = code.split("\n");

    const functionDecl = /^\s*function\s+(\w+)\s*\(([^)]*)\)\s*([^\{;]*)\{/;
    const sensitiveNamePattern =
      /(withdraw|transferOwnership|upgrade|set(?:Config|Parameter|Fee|Admin|Owner)?|grantRole|revokeRole|pause|unpause|mint|burn|treasury|emergency)/i;
    const schedulerNamePattern = /^(queue|schedule|propose)/i;
    const executeNamePattern = /^execute/i;
    const cancelNamePattern = /^cancel/i;

    const contractHasTracking =
      /(pending|queued|operations?|timelock|eta|executeAfter|unlockTime|operationId)/i.test(
        code,
      );
    const contractHasSchedule =
      /function\s+(?:queue|schedule|propose)\w*\s*\(/i.test(code);
    const contractHasExecute = /function\s+execute\w*\s*\(/i.test(code);
    const contractHasCancel = /function\s+cancel\w*\s*\(/i.test(code);
    const hasTimelockEvents =
      /event\s+\w*(Scheduled|Executed|Cancelled|Canceled)\w*\s*\(/i.test(code);

    const hasDelayEnforcement = (body: string): boolean => {
      const delayPatterns = [
        /block\.timestamp\s*>=/,
        /block\.timestamp\s*>\s*/,
        /\+\s*(TIMELOCK|DELAY|timelock|delay)/,
        /executeAfter|unlockTime|eta|readyAt|scheduledAt/i,
      ];
      return delayPatterns.some((pattern) => pattern.test(body));
    };

    const hasAuthorization = (signature: string, body: string): boolean => {
      const signatureAuth =
        /(onlyOwner|onlyAdmin|onlyRole|governance|timelockAdmin)/i;
      const bodyAuth = [
        /require\s*\([^)]*msg\.sender[^)]*(owner|admin|governance)[^)]*\)/i,
        /hasRole\s*\(/,
        /_checkRole\s*\(/,
        /onlyRole\s*\(/,
      ];

      if (signatureAuth.test(signature)) {
        return true;
      }

      return bodyAuth.some((pattern) => pattern.test(body));
    };

    const hasTrackingReference = (body: string): boolean => {
      const patterns = [
        /pending|queued|operations?|operationId|opId/i,
        /mapping\s*\(/,
        /delete\s+\w+/,
      ];
      return patterns.some((pattern) => pattern.test(body));
    };

    const isStateChanging = (body: string): boolean => {
      const stateChangePatterns = [
        /\b\w+\s*(?:\[[^\]]+\])?\s*(?:=|\+=|-=|\*=|\/=|%=)/,
        /\.transfer\s*\(/,
        /\.call\s*\{/,
        /\.send\s*\(/,
        /_grantRole\s*\(/,
        /_revokeRole\s*\(/,
      ];

      return stateChangePatterns.some((pattern) => pattern.test(body));
    };

    let i = 0;
    while (i < lines.length) {
      const match = lines[i].match(functionDecl);
      if (!match) {
        i++;
        continue;
      }

      const functionName = match[1];
      const functionSignatureSuffix = match[3] || "";
      const functionStartLine = i + 1;

      let braceDepth = 0;
      let started = false;
      const bodyLines: string[] = [];
      let endIndex = i;

      for (let j = i; j < lines.length; j++) {
        const line = lines[j];
        const openBraces = (line.match(/\{/g) || []).length;
        const closeBraces = (line.match(/\}/g) || []).length;

        if (openBraces > 0) {
          started = true;
        }

        if (started) {
          bodyLines.push(line);
        }

        braceDepth += openBraces;
        braceDepth -= closeBraces;

        if (started && braceDepth === 0) {
          endIndex = j;
          break;
        }
      }

      const functionBody = bodyLines.join("\n");
      const isViewOrPure = /\b(view|pure)\b/.test(functionSignatureSuffix);
      const isSensitive = sensitiveNamePattern.test(functionName);
      const isScheduler = schedulerNamePattern.test(functionName);
      const isExecutor = executeNamePattern.test(functionName);
      const isCanceller = cancelNamePattern.test(functionName);
      const hasAuth = hasAuthorization(functionSignatureSuffix, functionBody);

      // Scheduling / execution / cancellation operations should be role restricted.
      if ((isScheduler || isExecutor || isCanceller) && !hasAuth) {
        findings.push({
          startLine: functionStartLine,
          endLine: functionStartLine,
          message: `Timelock operation '${functionName}' lacks authorization checks`,
        });
      }

      // Execution operations must enforce delay.
      if (isExecutor && !hasDelayEnforcement(functionBody)) {
        findings.push({
          startLine: functionStartLine,
          endLine: functionStartLine,
          message: `Execution function '${functionName}' does not enforce timelock delay`,
        });
      }

      // Sensitive state-changing operations should not execute immediately.
      if (
        isSensitive &&
        !isScheduler &&
        !isExecutor &&
        !isCanceller &&
        !isViewOrPure
      ) {
        const stateChanging = isStateChanging(functionBody);
        if (stateChanging) {
          const hasDelay = hasDelayEnforcement(functionBody);
          const hasTracking =
            hasTrackingReference(functionBody) || contractHasTracking;
          const contractHasTimelockFlow =
            contractHasSchedule && contractHasExecute;

          if (!hasDelay || !hasTracking || !contractHasTimelockFlow) {
            findings.push({
              startLine: functionStartLine,
              endLine: functionStartLine,
              message: `Sensitive operation '${functionName}' lacks enforced timelock scheduling/delay`,
            });
          }
        }
      }

      i = endIndex + 1;
    }

    // Timelock systems should expose cancellation and event telemetry.
    if (contractHasSchedule && contractHasExecute && !contractHasCancel) {
      findings.push({
        startLine: 1,
        endLine: 1,
        message:
          "Timelock flow is missing cancellation capability for queued operations",
      });
    }

    if (
      (contractHasSchedule || contractHasExecute || contractHasCancel) &&
      !hasTimelockEvents
    ) {
      findings.push({
        startLine: 1,
        endLine: 1,
        message:
          "Timelock operations should emit schedule/execute/cancel events for transparency",
      });
    }

    return findings;
  }

  /**
   * Detects unsafe external call patterns (sol-008):
   *  1. Unchecked return values from .call() / .staticcall()
   *  2. Any use of .delegatecall() — executes foreign code in local storage context
   *  3. Checks-Effects-Interactions (CEI) pattern violations — state mutations after external calls
   */
  private detectUnsafeExternalCalls(
    code: string,
  ): Array<{ startLine: number; endLine: number; message: string }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      message: string;
    }> = [];
    const lines = code.split("\n");

    // Helpers ----------------------------------------------------------------

    /** Returns true when the line (or the immediately preceding line) contains a
     *  boolean-capture pattern such as `(bool success,` or `(bool ok,`. */
    const hasBoolCapture = (lineIdx: number): boolean => {
      const boolPattern = /\(\s*bool\b/;
      if (boolPattern.test(lines[lineIdx])) return true;
      if (lineIdx > 0 && boolPattern.test(lines[lineIdx - 1])) return true;
      return false;
    };

    /** Returns true when the trimmed string is a comment or empty. */
    const isCommentOrEmpty = (s: string): boolean =>
      !s || s.startsWith("//") || s.startsWith("*") || s.startsWith("/*");

    // Track multi-line block comments so we never inspect comment bodies.
    let inBlockComment = false;

    // Pass 1 — line-by-line checks -----------------------------------------
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();

      // Block-comment gating
      if (trimmed.startsWith("/*") || trimmed.startsWith("/**"))
        inBlockComment = true;
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith("//")) continue;

      // 1a. delegatecall — always flag regardless of return-value capture.
      //     delegatecall executes external bytecode inside the caller's own
      //     storage; using it with an untrusted or upgradeable target is
      //     critically dangerous.
      if (/\.delegatecall\s*\(/.test(lines[i])) {
        findings.push({
          startLine: i + 1,
          endLine: i + 1,
          message:
            "Use of delegatecall detected — target executes in caller storage context; " +
            "ensure the target contract is trusted, audited, and non-upgradeable",
        });
        continue; // Don't also fire the generic unchecked-call rule for the same line.
      }

      // 1b. .call() / .staticcall() without boolean return-value capture.
      if (/\.(call|staticcall)\s*[\({]/.test(lines[i]) && !hasBoolCapture(i)) {
        findings.push({
          startLine: i + 1,
          endLine: i + 1,
          message:
            "External call return value not checked — always capture and validate: " +
            '(bool success, ) = addr.call(...); require(success, "Call failed")',
        });
      }
    }

    // Pass 2 — function-scope CEI analysis ----------------------------------
    // Walk function bodies and flag any mapping / state-variable write that
    // appears AFTER the first external call inside the same function.

    const externalCallInBody =
      /\.(call|delegatecall|staticcall)\s*[\({]|\.transfer\s*\(|\.send\s*\(/;

    // Identifies mapping-style state mutations: `someMapping[key] op= value`
    const mappingMutation = /\b\w+\s*\[[^\]]+\]\s*(?:[+\-*\/%&|^]?=(?!=))/;

    // Keywords that introduce local variables — lines starting with these are
    // declarations, not state mutations.
    const localVarKeyword =
      /^\s*(?:uint(?:\d+)?|int(?:\d+)?|bool|address|bytes(?:\d+)?|string|mapping|struct|enum|memory|storage|calldata|var)\s+/;

    let j = 0;
    while (j < lines.length) {
      const funcMatch = lines[j].match(/^\s*function\s+(\w+)\s*\(/);
      if (funcMatch) {
        const functionStartLine = j + 1;
        let braceDepth = 0;
        const bodyLines: Array<{ line: string; num: number }> = [];
        let bodyStarted = false;

        // Collect all lines belonging to this function.
        for (let k = j; k < lines.length; k++) {
          const cl = lines[k];
          const opens = (cl.match(/\{/g) || []).length;
          const closes = (cl.match(/\}/g) || []).length;
          braceDepth += opens - closes;
          if (opens > 0) bodyStarted = true;
          if (bodyStarted) bodyLines.push({ line: cl, num: k + 1 });
          if (bodyStarted && braceDepth === 0) {
            j = k;
            break;
          }
        }

        // Find the first external call inside the function body.
        let firstCallLineNum = -1;
        for (const { line, num } of bodyLines) {
          const t = line.trim();
          if (!isCommentOrEmpty(t) && externalCallInBody.test(line)) {
            firstCallLineNum = num;
            break;
          }
        }

        // Look for state mutations AFTER that first external call.
        if (firstCallLineNum >= 0) {
          let ceiViolationFound = false;
          for (const { line, num } of bodyLines) {
            if (ceiViolationFound) break;
            if (num <= firstCallLineNum) continue;

            const t = line.trim();
            if (
              isCommentOrEmpty(t) ||
              t.startsWith("emit ") ||
              t.startsWith("require(") ||
              t.startsWith("revert") ||
              t === "}" ||
              localVarKeyword.test(line)
            ) {
              continue;
            }

            if (mappingMutation.test(t)) {
              findings.push({
                startLine: functionStartLine,
                endLine: functionStartLine,
                message:
                  "Checks-Effects-Interactions (CEI) violation — state is mutated after an external call; " +
                  "move all state updates before the external interaction to prevent reentrancy",
              });
              ceiViolationFound = true;
            }
          }
        }
      }
      j++;
    }

    return findings;
  }

  private detectExpensiveStringOperations(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    const expensiveStringPatterns = [
      /string\s+concat\s*\(/,
      /string\.concat\s*\(/,
      /abi\.encodePacked\s*\(.*string/,
      /string\s+\w+\s*=.*\+.*string/,
      /string\s+\w+\s*\+=.*string/,
      /string\s+\w+\s*=.*\".*\"/,
      /string\s+\w+\s*\+=.*\".*\"/,
    ];

    lines.forEach((line, index) => {
      if (expensiveStringPatterns.some((pattern) => pattern.test(line))) {
        findings.push({
          startLine: index + 1,
          endLine: index + 1,
        });
      }
    });

    return findings;
  }

  private detectNestedLoops(
    code: string,
  ): Array<{ startLine: number; endLine: number; depth: number }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      depth: number;
    }> = [];
    const lines = code.split("\n");

    const loopPattern = /\b(for|while)\s*\(/;

    let braceDepth = 0;
    let loopDepth = 0;
    const loopStack: number[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const openBraces = (line.match(/\{/g) || []).length;
      const closeBraces = (line.match(/\}/g) || []).length;

      if (loopPattern.test(line)) {
        loopDepth++;
        loopStack.push(i + 1);

        if (loopDepth > 1) {
          findings.push({
            startLine: i + 1,
            endLine: i + 1,
            depth: loopDepth,
          });
        }
      }

      braceDepth += openBraces;
      braceDepth -= closeBraces;

      while (braceDepth < loopStack.length - 1) {
        loopStack.pop();
        loopDepth--;
      }
    }

    return findings;
  }

  /**
   * Detects unsafe selfdestruct usage (sol-017)
   */
  private detectUnsafeSelfdestructUsage(code: string): Array<{
    startLine: number;
    endLine: number;
    message: string;
    suggestedFix: string;
    codeSnippet?: string;
  }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      message: string;
      suggestedFix: string;
      codeSnippet?: string;
    }> = [];
    const lines = code.split("\n");

    const functionPattern = /^\s*function\s+(\w+)\s*\(/;
    const authModifierPattern = /(onlyOwner|onlyAdmin|onlyRole|auth|hasRole)/i;
    const authRequirePattern =
      /require\s*\([^)]*(msg\.sender|hasRole|_checkRole)[^)]*\)/;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/\b(selfdestruct|suicide)\s*\(/.test(line)) {
        const destructLine = i + 1;
        let hasAuthCheck = false;
        let functionName = "unknown";

        for (let j = i; j >= 0; j--) {
          const checkLine = lines[j];
          const funcMatch = checkLine.match(functionPattern);
          if (funcMatch) {
            functionName = funcMatch[1];
            if (authModifierPattern.test(checkLine)) hasAuthCheck = true;
            break;
          }
          if (authRequirePattern.test(checkLine)) hasAuthCheck = true;
        }

        if (!hasAuthCheck) {
          findings.push({
            startLine: destructLine,
            endLine: destructLine,
            message: `Unsafe selfdestruct detected in function '${functionName}' without access controls. Selfdestruct can lock assets.`,
            suggestedFix:
              "Add access control modifier (onlyOwner/onlyAdmin) or multi-signature requirement",
            codeSnippet: `function ${functionName}() external onlyOwner { ... selfdestruct(payable(owner)); }`,
          });
        } else {
          findings.push({
            startLine: destructLine,
            endLine: destructLine,
            message: `Selfdestruct usage in function '${functionName}'. Ensure multi-sig or timelock is in place.`,
            suggestedFix:
              "Consider adding a timelock delay and multi-signature requirement",
          });
        }
      }
    }
    return findings;
  }

  private detectMissingEventEmissions(
    code: string,
  ): Array<{ startLine: number; endLine: number }> {
    const findings: Array<{ startLine: number; endLine: number }> = [];
    const lines = code.split("\n");

    const functionPattern =
      /^\s*function\s+(\w+)\s*\([^}]*\)\s*(\w+)?\s*(\w+)?\s*\{/;

    for (let i = 0; i < lines.length; i++) {
      const functionMatch = lines[i].match(functionPattern);
      if (functionMatch) {
        const functionName = functionMatch[1];
        const functionSignatureSuffix = functionMatch[2] || "";
        const isViewOrPure = /\b(view|pure)\b/.test(functionSignatureSuffix);
        const functionStartLine = i + 1;

        if (isViewOrPure) {
          continue;
        }

        let braceCount = 0;
        let hasStateMutation = false;
        let hasEventEmission = false;
        let bodyStarted = false;

        for (let j = i; j < lines.length; j++) {
          const currentLine = lines[j];
          const openBraces = (currentLine.match(/\{/g) || []).length;
          const closeBraces = (currentLine.match(/\}/g) || []).length;

          braceCount += openBraces;
          braceCount -= closeBraces;

          if (openBraces > 0) {
            bodyStarted = true;
          }

          if (bodyStarted) {
            if (/^\s*emit\s/.test(currentLine)) {
              hasEventEmission = true;
            }

            const stateMutationPatterns = [
              /\b\w+\s*(?:\[[^\]]+\])?\s*(?:=|\+=|-=|\*=|\/=|%=)\s*[^=]/,
              /\b\w+\s*\+\+/,
              /\b\w+\s*--/,
              /\.transfer\s*\(/,
              /\.call\s*\{.*value.*\}/,
              /payable\s*\(\s*\w+\s*\)\.transfer\s*\(/,
              /payable\s*\(\s*\w+\s*\)\.send\s*\(/,
            ];
            if (
              !hasStateMutation &&
              stateMutationPatterns.some((pattern) => pattern.test(currentLine))
            ) {
              hasStateMutation = true;
            }
          }

          if (braceCount === 0 && bodyStarted) {
            break;
          }
        }

        if (hasStateMutation && !hasEventEmission) {
          findings.push({
            startLine: functionStartLine,
            endLine: functionStartLine,
          });
        }
      }
    }

    return findings;
  }

  /**
   * Detects dead code paths (sol-015):
   * Identifies unreachable code after unconditional exit statements
   */
  private detectDeadCodePaths(code: string): Array<{
    startLine: number;
    endLine: number;
    message: string;
    suggestedFix: string;
  }> {
    const findings: Array<{
      startLine: number;
      endLine: number;
      message: string;
      suggestedFix: string;
    }> = [];
    const lines = code.split("\n");

    const functionPattern = /^\s*function\s+(\w+)\s*\(/;

    for (let i = 0; i < lines.length; i++) {
      const funcMatch = lines[i].match(functionPattern);
      if (!funcMatch) continue;

      const functionName = funcMatch[1];
      let braceDepth = 0;
      let bodyStarted = false;
      const bodyLines: Array<{ line: string; num: number; depth: number }> = [];

      for (let j = i; j < lines.length; j++) {
        const cl = lines[j];
        const opens = (cl.match(/\{/g) || []).length;
        const closes = (cl.match(/\}/g) || []).length;
        if (opens > 0) bodyStarted = true;
        braceDepth += opens - closes;
        if (bodyStarted)
          bodyLines.push({ line: cl, num: j + 1, depth: braceDepth });
        if (bodyStarted && braceDepth === 0) break;
      }

      let exitFoundAtLine = -1;
      let exitDepth = -1;

      for (const bl of bodyLines) {
        const trimmed = bl.line.trim();
        if (
          !trimmed ||
          trimmed.startsWith("//") ||
          trimmed.startsWith("*") ||
          trimmed === "{" ||
          trimmed === "}"
        )
          continue;

        const isUnconditionalExit =
          /^\s*return\b(?!s)/.test(bl.line) ||
          /^\s*revert\b/.test(bl.line) ||
          /^\s*selfdestruct\s*\(/.test(bl.line);

        if (isUnconditionalExit && bl.depth === 1) {
          exitFoundAtLine = bl.num;
          exitDepth = bl.depth;
        }
      }

      if (exitFoundAtLine > 0) {
        for (const bl of bodyLines) {
          const trimmed = bl.line.trim();
          if (
            bl.num > exitFoundAtLine &&
            bl.depth <= exitDepth &&
            !trimmed.startsWith("//") &&
            !trimmed.startsWith("*") &&
            trimmed !== "" &&
            trimmed !== "{" &&
            trimmed !== "}"
          ) {
            findings.push({
              startLine: exitFoundAtLine,
              endLine: bl.num,
              message: `Unreachable code detected in function '${functionName}' after unconditional exit at line ${exitFoundAtLine}`,
              suggestedFix: `Remove unreachable code after return/revert statement at line ${exitFoundAtLine}`,
            });
            break;
          }
        }
      }
    }
    return findings;
  }
}
