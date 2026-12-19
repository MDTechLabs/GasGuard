#!/usr/bin/env ts-node

/**
 * Rule Documentation Generator
 * 
 * Automatically generates markdown documentation for rules by extracting
 * metadata from rule implementations and creating structured docs.
 */

import * as fs from 'fs';
import * as path from 'path';
import { glob } from 'glob';

interface RuleMetadata {
  id: string;
  name: string;
  description: string;
  category: string;
  severity: string;
  language: string;
  dependencies: string[];
  examples?: string[];
  references?: string[];
  filePath: string;
}

interface DocumentationSection {
  title: string;
  category: string;
  rules: RuleMetadata[];
}

class RuleDocumentationGenerator {
  private outputDir: string;
  private rulesDir: string;

  constructor(outputDir: string = 'docs/rules', rulesDir: string = 'packages/rules/src') {
    this.outputDir = outputDir;
    this.rulesDir = rulesDir;
  }

  /**
   * Extract metadata from TypeScript rule files
   */
  private extractTSMetadata(filePath: string): RuleMetadata | null {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      
      // Extract class name and description
      const classMatch = content.match(/export\s+class\s+(\w+).*?implements\s+IRule\s*{[\s\S]*?id\s*=\s*['"`]([^'"`]+)['"`]/s);
      if (!classMatch) return null;

      const className = classMatch[1];
      const ruleId = classMatch[2];

      // Extract name and description
      const nameMatch = content.match(/name\s*=\s*['"`]([^'"`]+)['"`]/);
      const descMatch = content.match(/description\s*=\s*['"`]([^'"`]+)['"`]/);
      
      // Extract dependencies
      const depsMatch = content.match(/getDependencies\(\)\s*{\s*return\s*\[([^\]]*)\]/s);
      const dependencies = depsMatch 
        ? depsMatch[1].split(',').map(d => d.replace(/['"`\s]/g, '')).filter(Boolean)
        : [];

      // Determine category from file path
      const category = this.getCategoryFromPath(filePath);
      
      // Determine language from file path
      const language = this.getLanguageFromPath(filePath);

      // Extract examples from comments
      const examples = this.extractExamples(content);

      return {
        id: ruleId,
        name: nameMatch?.[1] || className,
        description: descMatch?.[1] || 'No description available',
        category,
        severity: 'medium', // Default, can be enhanced
        language,
        dependencies,
        examples,
        filePath
      };
    } catch (error) {
      console.error(`Error extracting metadata from ${filePath}:`, error);
      return null;
    }
  }

  /**
   * Extract metadata from Rust rule files
   */
  private extractRustMetadata(filePath: string): RuleMetadata | null {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      
      // Look for struct that implements Rule trait
      const structMatch = content.match(/pub\s+struct\s+(\w+)[\s\S]*?impl\s+Rule\s+for\s+\1/);
      if (!structMatch) return null;

      const structName = structMatch[1];

      // Extract name and description from Rule trait implementation
      const nameMatch = content.match(/fn name\(&self\)\s*->\s*&str\s*{\s*['"`]([^'"`]+)['"`]/s);
      const descMatch = content.match(/fn description\(&self\)\s*->\s*&str\s*{\s*['"`]([^'"`]+)['"`]/s);

      // Determine category from file path
      const category = this.getCategoryFromPath(filePath);
      
      // Determine language (Rust rules are typically for Solidity/Soroban)
      const language = this.getLanguageFromPath(filePath);

      return {
        id: structName.toLowerCase(),
        name: nameMatch?.[1] || structName,
        description: descMatch?.[1] || 'No description available',
        category,
        severity: 'medium',
        language,
        dependencies: [], // Rust rules don't currently use dependencies
        filePath
      };
    } catch (error) {
      console.error(`Error extracting metadata from ${filePath}:`, error);
      return null;
    }
  }

  private getCategoryFromPath(filePath: string): string {
    const parts = filePath.split(path.sep);
    if (parts.includes('solidity')) return 'solidity';
    if (parts.includes('soroban')) return 'soroban';
    if (parts.includes('vyper')) return 'vyper';
    return 'general';
  }

  private getLanguageFromPath(filePath: string): string {
    const parts = filePath.split(path.sep);
    if (parts.includes('solidity')) return 'solidity';
    if (parts.includes('soroban')) return 'rust';
    if (parts.includes('vyper')) return 'vyper';
    return path.extname(filePath).replace('.', '');
  }

  private extractExamples(content: string): string[] {
    const examples: string[] = [];
    
    // Look for @example annotations in comments
    const exampleMatches = content.match(/\/\*\*[\s\S]*?\*\/|\/\/.*@example[\s\S]*?(?=\n\/\/|\n\/\*|\n$)/g);
    if (exampleMatches) {
      exampleMatches.forEach(match => {
        if (match.includes('@example')) {
          examples.push(match.trim());
        }
      });
    }
    
    return examples;
  }

  /**
   * Scan for all rule files and extract metadata
   */
  private async scanRules(): Promise<RuleMetadata[]> {
    const rules: RuleMetadata[] = [];

    // Scan TypeScript files
    const tsFiles = await glob('**/*.ts', { 
      cwd: this.rulesDir,
      ignore: ['**/node_modules/**', '**/dist/**']
    });

    for (const file of tsFiles) {
      const fullPath = path.join(this.rulesDir, file);
      const metadata = this.extractTSMetadata(fullPath);
      if (metadata) {
        rules.push(metadata);
      }
    }

    // Scan Rust files
    const rsFiles = await glob('**/*.rs', { 
      cwd: this.rulesDir,
      ignore: ['**/target/**']
    });

    for (const file of rsFiles) {
      const fullPath = path.join(this.rulesDir, file);
      const metadata = this.extractRustMetadata(fullPath);
      if (metadata) {
        rules.push(metadata);
      }
    }

    return rules;
  }

  /**
   * Group rules by category
   */
  private groupRulesByCategory(rules: RuleMetadata[]): DocumentationSection[] {
    const grouped = new Map<string, RuleMetadata[]>();
    
    rules.forEach(rule => {
      if (!grouped.has(rule.category)) {
        grouped.set(rule.category, []);
      }
      grouped.get(rule.category)!.push(rule);
    });

    return Array.from(grouped.entries()).map(([category, rules]) => ({
      title: category.charAt(0).toUpperCase() + category.slice(1) + ' Rules',
      category,
      rules: rules.sort((a, b) => a.name.localeCompare(b.name))
    }));
  }

  /**
   * Generate markdown for a single rule
   */
  private generateRuleMarkdown(rule: RuleMetadata): string {
    let markdown = `## ${rule.name}\n\n`;
    markdown += `**Rule ID:** \`${rule.id}\`\n\n`;
    markdown += `**Language:** ${rule.language}\n\n`;
    markdown += `**Category:** ${rule.category}\n\n`;
    markdown += `**Severity:** ${rule.severity}\n\n`;
    
    if (rule.dependencies.length > 0) {
      markdown += `**Dependencies:** ${rule.dependencies.map(d => `\`${d}\``).join(', ')}\n\n`;
    }

    markdown += `### Description\n\n${rule.description}\n\n`;

    if (rule.examples && rule.examples.length > 0) {
      markdown += `### Examples\n\n`;
      rule.examples.forEach(example => {
        markdown += `${example}\n\n`;
      });
    }

    markdown += `### Implementation\n\n`;
    markdown += `**File:** \`${rule.filePath}\`\n\n`;

    return markdown;
  }

  /**
   * Generate documentation index
   */
  private generateIndex(sections: DocumentationSection[]): string {
    let markdown = `# GasGuard Rules Documentation\n\n`;
    markdown += `This documentation is automatically generated from the rule implementations.\n\n`;
    markdown += `## Overview\n\n`;
    markdown += `GasGuard includes ${sections.reduce((sum, s) => sum + s.rules.length, 0)} rules across ${sections.length} categories.\n\n`;

    sections.forEach(section => {
      markdown += `### [${section.title}](rules/${section.category.toLowerCase()}.md)\n\n`;
      section.rules.forEach(rule => {
        markdown += `- [${rule.name}](rules/${section.category.toLowerCase()}.md#${rule.name.toLowerCase().replace(/\s+/g, '-')}) - ${rule.description}\n`;
      });
      markdown += '\n';
    });

    markdown += `---\n\n`;
    markdown += `*This documentation was generated automatically by the Rule Documentation Generator.*\n`;

    return markdown;
  }

  /**
   * Generate all documentation files
   */
  async generate(): Promise<void> {
    console.log('Scanning for rules...');
    const rules = await this.scanRules();
    console.log(`Found ${rules.length} rules`);

    if (rules.length === 0) {
      console.log('No rules found. Nothing to document.');
      return;
    }

    // Group rules by category
    const sections = this.groupRulesByCategory(rules);

    // Create output directory
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }

    // Generate category-specific files
    for (const section of sections) {
      const fileName = `${section.category.toLowerCase()}.md`;
      const filePath = path.join(this.outputDir, fileName);
      
      let markdown = `# ${section.title}\n\n`;
      
      section.rules.forEach(rule => {
        markdown += this.generateRuleMarkdown(rule);
        markdown += '---\n\n';
      });

      fs.writeFileSync(filePath, markdown);
      console.log(`Generated: ${filePath}`);
    }

    // Generate index file
    const indexPath = path.join(this.outputDir, '..', 'RULES.md');
    const indexMarkdown = this.generateIndex(sections);
    fs.writeFileSync(indexPath, indexMarkdown);
    console.log(`Generated: ${indexPath}`);

    console.log('Documentation generation complete!');
  }
}

import { logger } from '../lib/logger';

/**
 * Replay policy for `idempotent()` (#123).
 *
 * When a guarded request finishes, the middleware either stores the response
 * and replays it for the key's whole TTL ("replay"), or deletes the key so the
 * client can retry with the same `Idempotency-Key` ("release").
 *
 * The decision is made from the error code, not the HTTP status. Several 4xx
 * answers are temporary: `PAYMENT_NOT_FOUND` (402) when the RPC node has not
 * indexed the payment yet, `PAYMENT_CLAIM_IN_PROGRESS` (409),
 * `LLM_RATE_LIMITED` (429). Replaying one of them for 24 hours would lock out
 * a user who has already paid.
 *
 * Order of rules:
 *   1. status >= 500                      -> release
 *   2. no error body (2xx/3xx)            -> replay
 *   3. route override for the code        -> as configured
 *   4. RETRYABLE_CODES / TERMINAL_CODES   -> release / replay
 *   5. unclassified code                  -> release for temporary statuses
 *                                            (202, 408, 423, 425, 429, 499),
 *                                            otherwise replay, with a warning
 *
 * Every code a guarded route can emit must be in exactly one of the two sets.
 * tests/idempotency-policy.test.ts scans the guarded handlers and fails on a
 * missing code, so add new codes here when you add them to the code base.
 */
export type ReplayDecision = 'replay' | 'release';

/** Temporary failure: the same request may succeed later. Release the key. */
export const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  // The payment or the chain has not caught up yet; the same request can succeed in seconds.
  'CHAIN_PENDING', 'CHAIN_TX_EXPIRED', 'COPY_TRADE_PENDING', 'IPFS_NOT_FOUND',
  'MARKET_NOT_ON_CHAIN', 'PAYMENT_CLAIM_IN_PROGRESS', 'PAYMENT_NOT_FOUND',
  'PAYMENT_SUBACCOUNT_UNPROVEN', 'QUESTION_NOT_PINNED', 'TRACE_NOT_PUBLISHED',
  // Another operation holds the work; retry after it ends.
  'GENERATION_IN_PROGRESS',
  // Rate, budget and quota limits that reset on their own.
  'AUTH_IP_LIMIT', 'FEE_SPEND_BUDGET_EXCEEDED', 'LLM_BUDGET_EXCEEDED', 'LLM_RATE_LIMITED',
  'POW_INVALID', 'POW_REQUIRED', 'TOO_MANY_PAYMENT_INTENTS',
  // A dependency is down, saturated or slow.
  'AGENT_CONTROL_UNAVAILABLE', 'AUTH_UNAVAILABLE', 'BUILD_FAILED', 'CHAIN_ERROR',
  'CHAIN_EVENT_UNDECODABLE', 'CHAIN_META_UNSUPPORTED', 'CHAIN_READ_FAILED',
  'CHAIN_READ_INCOMPLETE', 'CHAIN_READ_INCONSISTENT', 'CHANNELS_EXHAUSTED',
  'CHANNELS_NOT_CONFIGURED', 'CLIENT_ABORTED', 'EMBEDDING_UNAVAILABLE',
  'ENTITLEMENT_KEYS_UNAVAILABLE', 'EXIT_BALANCE_UNAVAILABLE', 'FEATURE_DISABLED',
  'IPFS_NOT_CONFIGURED', 'IPFS_RETRIEVAL_FAILED', 'IPFS_UPLOAD_FAILED', 'LLM_CALL_FAILED',
  'LLM_CIRCUIT_OPEN', 'LLM_UNAVAILABLE', 'MARKET_EXPOSURE_RAW_UNAVAILABLE', 'NO_FRESH_SOURCE',
  'PRICE_STALE', 'RECEIPT_KEY_UNAVAILABLE', 'RECEIPT_SIGNING_FAILED', 'SEQUENCE_SEAM_UNAVAILABLE',
  'SIGNAL_SNAPSHOT_MISSING', 'TRADE_FAILED', 'UPSTREAM_SATURATED', 'UPSTREAM_TIMEOUT',
  // Server faults. The middleware releases every 5xx anyway; listed so the table is complete.
  'DATA_INTEGRITY_VIOLATION', 'FEE_BUMP_FEE_MISMATCH', 'FEE_BUMP_NO_SIGNER',
  'FEE_SIMULATION_MISMATCH', 'GUARDIAN_NOT_CONFIGURED', 'INTERNAL_ERROR', 'INTERNAL_SERVER_ERROR',
  'IPFS_HASH_MISMATCH', 'KEK_NOT_FOUND', 'MISSING_MARKET_ID', 'MISSING_TRACE',
  'SIGNAL_SNAPSHOT_CORRUPT', 'TIMEBOUND_SIMULATION_MISMATCH',
]);

/** Final answer: repeating the request cannot change it. Store and replay. */
export const TERMINAL_CODES: ReadonlySet<string> = new Set([
  'ADMIN_NOT_FOUND', 'AGENT_PAUSED', 'ALLOWANCE_DAILY_LIMIT', 'ALLOWANCE_NONCE_REUSED',
  'ALLOWANCE_PER_TRACE_LIMIT', 'ALLOWANCE_RESERVATION_COMMITTED',
  'ALLOWANCE_RESERVATION_NOT_FOUND', 'ALREADY_FINALIZED', 'ARCHIVED_ENTRY',
  'AUTHENTICATION_FAILED', 'BREAKER_WOULD_TRIP', 'CANNOT_CANCEL_AFTER_PIN', 'CHALLENGE_EXPIRED',
  'CHALLENGE_NOT_FOUND', 'CHALLENGE_SIGNATURE_INVALID', 'COPY_TRADE_ALREADY_CONFIRMED',
  'COPY_TRADE_AMBIGUOUS_EVENTS', 'COPY_TRADE_AMOUNT_EXCEEDED', 'COPY_TRADE_INVALID_EVENT',
  'COPY_TRADE_INVALID_STATE', 'COPY_TRADE_LIMIT_REACHED', 'COPY_TRADE_NOT_A_BUY',
  'COPY_TRADE_NOT_FOUND', 'COPY_TRADE_NO_TRADE_EVENT', 'COPY_TRADE_STATE_CHANGED',
  'COPY_TRADE_TX_ALREADY_USED', 'COPY_TRADE_TX_FAILED', 'COPY_TRADE_WRONG_MARKET',
  'COPY_TRADE_WRONG_SIDE', 'COPY_TRADE_WRONG_TRADER', 'CREATION_ALREADY_CLAIMED',
  'DISPUTE_NOT_FOUND', 'EDGE_CONSUMED', 'EXIT_ILLIQUID', 'EXIT_MARKET_CLOSED', 'EXIT_NO_SHARES',
  'EXIT_PLAN_UNVERIFIED', 'EXPIRED_REQUEST', 'FEE_BUMP_CAP_EXCEEDED', 'GUARDIAN_MISMATCH',
  'HEDGE_MARKET_NOT_FOUND', 'IMPACT_TOO_HIGH', 'INSUFFICIENT_EDGE', 'INSUFFICIENT_HEDGE_LIQUIDITY',
  'INVALID_ADDRESS', 'INVALID_ALLOWANCE', 'INVALID_CHALLENGE', 'INVALID_CONFIDENCE_INTERVAL',
  'INVALID_ENVELOPE_KIND', 'INVALID_FRACTION', 'INVALID_JOB_ID', 'INVALID_LLM_JSON',
  'INVALID_MARKET_ID', 'INVALID_MEMO', 'INVALID_RECEIPT_DOCUMENT', 'INVALID_RECEIPT_JWS',
  'INVALID_RECEIPT_SIGNATURE', 'INVALID_SIGNATURE', 'INVALID_TOKEN', 'INVALID_TRACE_ID',
  'IPFS_CID_HASH_CONFLICT', 'IPFS_CONTENT_TOO_LARGE', 'IPFS_INVALID_HASH',
  'IPFS_NON_PLAIN_DOCUMENT', 'JOB_NOT_FOUND', 'JSON_TOO_COMPLEX', 'LAST_SUPER_ADMIN',
  'LIMIT_PRICE_UNREACHABLE', 'LLM_STRUCTURED_OUTPUT_FAILED', 'MARKET_MISMATCH',
  'MARKET_NOT_ACTIVE', 'MARKET_NOT_FOUND', 'MARKET_NOT_TRADABLE', 'MARKET_RESOLUTION_PENDING',
  'MISSING_RECEIPT_DOCUMENT', 'MISSING_TRACE_ID', 'NO_ACCESS', 'NO_ACTIVE_WEIGHT_SET', 'NO_EDGE',
  'NO_PROPOSAL', 'NO_USABLE_SIGNALS', 'PAYMENT_ALREADY_USED', 'PAYMENT_FAILED',
  'PAYMENT_INSUFFICIENT', 'PAYMENT_INTENT_CLOSED', 'PAYMENT_INTENT_NOT_FOUND',
  'PAYMENT_INTENT_TX_MISMATCH', 'PAYMENT_MEMO_MISMATCH', 'PAYMENT_TRANSFER_ALREADY_CLAIMED',
  'PAYMENT_WRONG_RECIPIENT', 'PAYMENT_WRONG_SENDER', 'PAYMENT_WRONG_TOKEN',
  'POSITION_ACCOUNTING_RAW_MISSING', 'POSITION_CLOSED', 'POSITION_EXISTS', 'POSITION_NOT_FOUND',
  'PROPOSAL_REJECTED_BY_GUARD', 'QUESTION_HASH_MISMATCH', 'RECEIPT_CHAIN_MISMATCH',
  'RECEIPT_NOT_FOUND', 'RECEIPT_OWNER_MISMATCH', 'REPLAYED_NONCE', 'RESOLUTION_HASH_MISMATCH',
  'ROLE_NOT_FOUND', 'RUN_NOT_FOUND', 'RUN_NOT_RETRYABLE', 'SCHEMA_VALIDATION_FAILED',
  'SELF_APPROVAL', 'SIMULATION_FAILED', 'SPEC_DRIFT_UNACKED', 'STEP_UP_REQUIRED', 'TOKEN_EXPIRED',
  'TOKEN_IN_QUERY', 'TRACE_HASH_MISMATCH', 'TRACE_KEY_NOT_FOUND', 'TRACE_LOCKED',
  'TRACE_NOT_FOUND', 'TRACE_NOT_TRUSTED', 'TRADE_DEADLINE_PASSED', 'UNKNOWN_RECEIPT_KEY',
  'UNSUPPORTED_CIPHER_ALG', 'UNSUPPORTED_SCHEMA_VERSION', 'USE_X402', 'VALIDATION_ERROR',
  'WEIGHT_SET_NOT_APPROVED', 'WEIGHT_SET_NOT_DRAFT', 'WEIGHT_SET_NOT_FOUND',
  'WEIGHT_SET_REGRESSION',
]);

/**
 * Per-route exceptions, keyed `METHOD /path-below-the-api-prefix`. Use them
 * when a code means something different on one route.
 */
export const ROUTE_OVERRIDES: Readonly<Record<string, Readonly<Record<string, ReplayDecision>>>> = {
  // A new LLM run can produce valid output, so these are not final on this route.
  'POST /markets/generate': {
    LLM_STRUCTURED_OUTPUT_FAILED: 'release',
    INVALID_LLM_JSON: 'release',
    SCHEMA_VALIDATION_FAILED: 'release',
    INVALID_CONFIDENCE_INTERVAL: 'release',
    PROPOSAL_REJECTED_BY_GUARD: 'release',
    NO_USABLE_SIGNALS: 'release',
  },
  // The confirming transaction may not be indexed yet.
  'PATCH /trade/copy/:id/confirm': {
    COPY_TRADE_NO_TRADE_EVENT: 'release',
    SIMULATION_FAILED: 'release',
  },
  'POST /traces/:id/unlock': {
    SIMULATION_FAILED: 'release',
  },
};

const TEMPORARY_STATUSES: ReadonlySet<number> = new Set([202, 408, 423, 425, 429, 499]);

function errorCodeOf(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const error = (body as { error?: unknown }).error;
  if (error === null || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function overrideFor(method: string, route: string, code: string): ReplayDecision | undefined {
  for (const [key, codes] of Object.entries(ROUTE_OVERRIDES)) {
    const space = key.indexOf(' ');
    if (key.slice(0, space) !== method) continue;
    const path = key.slice(space + 1);
    if (route === path || route.endsWith(path)) return codes[code];
  }
  return undefined;
}

export function replayDecision(input: {
  method: string;
  route: string;
  status: number;
  body: unknown;
}): ReplayDecision {
  const { method, route, status, body } = input;
  if (status >= 500) return 'release';

  const code = errorCodeOf(body);
  if (code === undefined) return TEMPORARY_STATUSES.has(status) && status !== 202 ? 'release' : 'replay';

  const override = overrideFor(method, route, code);
  if (override) return override;
  if (RETRYABLE_CODES.has(code)) return 'release';
  if (TERMINAL_CODES.has(code)) return 'replay';

  logger.warn({ code, status, method, route }, 'Idempotency: unclassified error code; add it to idempotency-policy.ts');
  return TEMPORARY_STATUSES.has(status) ? 'release' : 'replay';
}

// CLI interface
if (require.main === module) {
  const generator = new RuleDocumentationGenerator();
  generator.generate().catch(console.error);
}

export { RuleDocumentationGenerator };
export type { RuleMetadata };
