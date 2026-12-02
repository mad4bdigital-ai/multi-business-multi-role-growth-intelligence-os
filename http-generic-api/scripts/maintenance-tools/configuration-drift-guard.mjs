import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { discoverConfigurationCandidates } from "./configuration-candidate-discovery.mjs";

const CONTRACT = "mad4b.configuration-drift-guard.v1";
const BASELINE_EXTENSION_CONTRACT = "mad4b.configuration-drift-baseline-extension.v1";
const DEFAULT_POLICY = "docs/governance/configuration-drift-policy.json";
const DEFAULT_BASELINE_EXTENSION = "docs/governance/configuration-drift-baseline-extensions.json";
const DEFAULT_OUTPUT_DIR = ".artifacts/configuration-drift-guard";

function parseArgs(argv) {
  const args = {};
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2).replaceAll("-", "_");
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) args[key] = true;
    else { args[key] = value; index += 1; }
  }
  return args;
}

function sha256(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function fingerprint(candidate) {
  return [candidate.path, candidate.symbol, candidate.expression_kind, candidate.suggested_config_key].join("|");
}

function validSuppression(suppression, now = new Date()) {
  if (!suppression || typeof suppression !== "object") return false;
  if (!suppression.fingerprint || !suppression.owner || !suppression.reason || !suppression.expires_at) return false;
  const expiry = new Date(suppression.expires_at);
  return Number.isFinite(expiry.getTime()) && expiry > now;
}

function finding(code, severity, message, details = {}) {
  return { code, severity, message, ...details };
}

async function loadJson(path, fallback = null) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch { return fallback; }
}

function validateBaselineExtension(extension) {
  const findings = [];
  if (!extension || extension.contract !== BASELINE_EXTENSION_CONTRACT || extension.schema_version !== 1) {
    findings.push(finding("BASELINE_EXTENSION_INVALID", "critical", `Baseline extension must use ${BASELINE_EXTENSION_CONTRACT} schema_version=1.`));
    return { findings, fingerprints: [] };
  }
  if (!Array.isArray(extension.entries)) {
    findings.push(finding("BASELINE_EXTENSION_ENTRIES_INVALID", "critical", "Baseline extension entries must be an array."));
    return { findings, fingerprints: [] };
  }
  if (extension.safety?.report_only !== true
      || extension.safety?.runtime_mutation_allowed !== false
      || extension.safety?.production_activation_allowed !== false
      || extension.safety?.secrets_included !== false) {
    findings.push(finding("BASELINE_EXTENSION_SAFETY_DRIFT", "critical", "Baseline extension safety must remain report-only, mutation-denying, Production-denying, and secret-free."));
  }
  const seen = new Set();
  const fingerprints = [];
  for (const [index, entry] of extension.entries.entries()) {
    const path = `entries[${index}]`;
    if (!entry || typeof entry !== "object" || !entry.fingerprint || !entry.owner || !entry.reason) {
      findings.push(finding("BASELINE_EXTENSION_ENTRY_INVALID", "critical", "Every baseline extension entry requires fingerprint, owner, and reason.", { path }));
      continue;
    }
    if (entry.lifecycle !== "permanent" || entry.configuration_class !== "ci_governance_input") {
      findings.push(finding("BASELINE_EXTENSION_CLASSIFICATION_INVALID", "critical", "Baseline extension entries must be permanent ci_governance_input entries.", { path, fingerprint: entry.fingerprint }));
    }
    if (entry.contains_secret_value !== false || entry.grants_runtime_mutation !== false || entry.grants_production_activation !== false) {
      findings.push(finding("BASELINE_EXTENSION_ENTRY_UNSAFE", "critical", "Baseline extension entries cannot contain secret values or grant runtime/Production mutation authority.", { path, fingerprint: entry.fingerprint }));
    }
    if (seen.has(entry.fingerprint)) {
      findings.push(finding("BASELINE_EXTENSION_DUPLICATE", "high", "Baseline extension fingerprints must be unique.", { path, fingerprint: entry.fingerprint }));
      continue;
    }
    seen.add(entry.fingerprint);
    fingerprints.push(entry.fingerprint);
  }
  return { findings, fingerprints };
}

// Operational bindings stay separate from CI-only extensions and from execution authority.
async function validateOperationalReviews(reviews, candidates, occupied) {
  const findings = [];
  const accepted = [];
  const seen = new Set();
  const digest = /^[0-9a-f]{64}$/u;
  if (reviews === undefined) return { findings, fingerprints: accepted };
  if (!Array.isArray(reviews)) return { findings: [finding("OPERATIONAL_REVIEW_INVALID", "high", "Operational binding reviews must be an array.")], fingerprints: accepted };
  for (const entry of reviews) {
    const key = entry?.fingerprint;
    const matches = candidates.filter((candidate) => fingerprint(candidate) === key);
    const roles = new Set();
    const paths = new Set();
    let valid = typeof key === "string" && key.length > 0 && !seen.has(key) && !occupied.has(key)
      && typeof entry.owner === "string" && entry.owner.trim().length > 0
      && typeof entry.reason === "string" && entry.reason.trim().length > 0
      && ["runtime_setting", "policy_candidate"].includes(entry.candidate_class)
      && digest.test(entry.source_sha256 || "") && matches.length > 0
      && matches.every((candidate) => candidate.candidate_class === entry.candidate_class && candidate.source_hash === entry.source_sha256 && candidate.secrets_included === false)
      && entry.contains_secret_value === false && entry.grants_runtime_mutation === false && entry.grants_production_activation === false
      && Array.isArray(entry.references);
    if (valid) {
      for (const ref of entry.references) {
        const safePath = typeof ref?.path === "string" && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(ref.path)
          && !ref.path.split("/").some((part) => part === "." || part === "..") && !paths.has(ref.path);
        if (!safePath || typeof ref.role !== "string" || roles.has(ref.role) || !digest.test(ref.sha256 || "")) { valid = false; break; }
        try { if (await realpath(ref.path) !== resolve(ref.path) || createHash("sha256").update(await readFile(ref.path)).digest("hex") !== ref.sha256) { valid = false; break; } }
        catch { valid = false; break; }
        roles.add(ref.role); paths.add(ref.path);
      }
      valid = valid && ["contract", "resolver", "regression"].every((role) => roles.has(role));
    }
    if (!valid) findings.push(finding("OPERATIONAL_REVIEW_INVALID", "high", "Operational review requires a unique current candidate, exact source and contract/resolver/regression digests, owner, and no mutation authority.", { fingerprint: typeof key === "string" ? key : null }));
    else accepted.push(key);
    seen.add(key);
  }
  return { findings, fingerprints: accepted };
}

function checkAuthority(policy, repositoryPolicy) {
  const findings = [];
  if (repositoryPolicy?.contract !== "mad4b.repository-maintenance-tool-governance.v1") {
    findings.push(finding("AUTHORITY_POLICY_INVALID", "critical", "Repository maintenance authority policy contract is invalid."));
  }
  const tools = [
    ["configuration-candidate-discovery", "http-generic-api/scripts/maintenance-tools/configuration-candidate-discovery.mjs", "mad4b.configuration-candidate-discovery.v1"],
    ["configuration-drift-guard", "http-generic-api/scripts/maintenance-tools/configuration-drift-guard.mjs", "mad4b.configuration-drift-guard.v1"],
  ];
  for (const [key, entrypoint, reportContract] of tools) {
    const tool = repositoryPolicy?.tools?.[key];
    if (!tool) findings.push(finding("DISCOVERY_TOOL_UNREGISTERED", "critical", `${key} is absent from the central authority registry.`));
    else {
      if (tool.mode !== "read_only") findings.push(finding("DISCOVERY_TOOL_MODE_DRIFT", "critical", `${key} must remain read_only.`));
      if (tool.entrypoint !== entrypoint) findings.push(finding("DISCOVERY_TOOL_ENTRYPOINT_DRIFT", "critical", `${key} entrypoint drifted.`));
      if (tool.report_contract !== reportContract) findings.push(finding("DISCOVERY_TOOL_CONTRACT_DRIFT", "critical", `${key} report contract drifted.`));
    }
  }
  if (!Array.isArray(policy.required_contract_paths) || policy.required_contract_paths.length === 0) {
    findings.push(finding("DRIFT_POLICY_CONTRACT_SCOPE_MISSING", "critical", "Drift policy must declare required contract paths."));
  }
  return findings;
}

function checkContractScope(policy, e2eContracts = [], additionalRequiredPaths = []) {
  const findings = [];
  const contracts = e2eContracts.filter(Boolean);
  const include = new Set(contracts.flatMap((contract) => Array.isArray(contract?.scope?.include) ? contract.scope.include : []));
  const requiredPaths = [...new Set([...(policy.required_contract_paths || []), ...additionalRequiredPaths])];
  for (const requiredPath of requiredPaths) {
    if (!include.has(requiredPath)) findings.push(finding("E2E_SCOPE_DRIFT", "critical", `No E2E contract covers required path ${requiredPath}.`, { path: requiredPath }));
  }
  for (const contract of contracts) {
    if (contract.secrets_included !== false) findings.push(finding("E2E_SECRET_FLAG_DRIFT", "critical", "Every configuration E2E contract must declare secrets_included=false.", { feature_key: contract.feature_key || null }));
    if (contract.current_phase === "production") findings.push(finding("E2E_PRODUCTION_PHASE_DRIFT", "critical", "Configuration control plane cannot enter Production phase.", { feature_key: contract.feature_key || null }));
  }
  if (contracts.length === 0) findings.push(finding("E2E_CONTRACT_MISSING", "critical", "At least one configuration E2E contract is required."));
  return findings;
}

function checkSafety(report, manifest, policy) {
  const findings = [];
  const falseFlags = ["repository_mutation_executed", "database_mutation_executed", "protected_ref_mutation_executed", "secrets_included"];
  for (const flag of falseFlags) if (report?.[flag] !== false) findings.push(finding("REPORT_SAFETY_FLAG_DRIFT", "critical", `${flag} must remain false.`));
  for (const flag of ["migration_generation_allowed", "runtime_mutation_allowed", "secrets_included"]) {
    if (manifest?.[flag] !== false) findings.push(finding("MANIFEST_SAFETY_FLAG_DRIFT", "critical", `${flag} must remain false.`));
  }
  if (report?.mode !== "report-only") findings.push(finding("DISCOVERY_MODE_DRIFT", "critical", "Discovery report mode must remain report-only."));
  if (report?.summary?.secret_candidates > (policy.max_existing_secret_candidates ?? Number.MAX_SAFE_INTEGER)) findings.push(finding("SECRET_CANDIDATE_COUNT_DRIFT", "high", "Existing secret candidate count exceeded governed baseline ceiling.", { actual: report.summary.secret_candidates, maximum: policy.max_existing_secret_candidates }));
  return findings;
}

function renderMarkdown(result) {
  const rows = result.findings.length
    ? result.findings.map((item) => `| ${item.severity} | ${item.code} | ${item.path || "—"} | ${item.message} |`).join("\n")
    : "| none | — | — | No configuration drift detected. |";
  return `# Configuration Drift Guard\n\n- Contract: \`${result.contract}\`\n- Result: **${result.ok ? "PASS" : "FAIL"}**\n- Current candidates: ${result.current_candidate_count}\n- Baseline candidates: ${result.baseline_candidate_count}\n- Baseline extension candidates: ${result.baseline_extension_count}\n- New candidates: ${result.new_candidate_count}\n- Suppressed new candidates: ${result.suppressed_candidate_count}\n- Removed candidates: ${result.removed_candidate_count}\n- Repository mutation: no\n- Database mutation: no\n- Production activation: no\n- Secrets included: no\n\n| Severity | Code | Path | Finding |\n|---|---|---|---|---|\n${rows}\n`;
}

export async function runConfigurationDriftGuard({ repositoryRoot = process.cwd(), policyPath = DEFAULT_POLICY, baselineExtensionPath = DEFAULT_BASELINE_EXTENSION, outputDir = DEFAULT_OUTPUT_DIR, failOnDrift = false } = {}) {
  const originalCwd = process.cwd();
  process.chdir(repositoryRoot);
  try {
    const policy = await loadJson(policyPath, null);
    const baselineExtension = await loadJson(baselineExtensionPath, null);
    const baselineExtensionValidation = validateBaselineExtension(baselineExtension);
    const repositoryPolicy = await loadJson(".github/repository-maintenance-tool-governance.json", null);
    const e2eContracts = await Promise.all([
      loadJson(".changes/e2e/configuration-drift-guard-20260815.json", null),
      loadJson(".changes/e2e/platform-configuration-control-plane-20260815.json", null),
    ]);
    const reportDir = resolve(outputDir, "discovery");
    const report = await discoverConfigurationCandidates({ repositoryRoot, inventoryPath: policy?.inventory_path || "docs/repository-inventory.json", outputDir: reportDir });
    const manifest = await loadJson(resolve(reportDir, "configuration-candidates-manifest.json"), null);
    const policyBaseline = new Set(policy?.baseline_fingerprints || []);
    const extensionBaseline = new Set(baselineExtensionValidation.fingerprints);
    const allSuppressions = Array.isArray(policy?.suppressions) ? policy.suppressions : [];
    const reviewed = await validateOperationalReviews(policy?.operational_binding_reviews, report.candidates || [], new Set([...policyBaseline, ...extensionBaseline, ...allSuppressions.map((item) => item?.fingerprint)]));
    const baseline = new Set([...policyBaseline, ...extensionBaseline, ...reviewed.fingerprints]);
    const current = new Set((report.candidates || []).map(fingerprint));
    const validSuppressions = allSuppressions.filter((item) => validSuppression(item));
    const suppressions = new Map(validSuppressions.map((item) => [item.fingerprint, item]));
    const newCandidates = [...current].filter((item) => !baseline.has(item)).sort();
    const suppressed = newCandidates.filter((item) => suppressions.has(item));
    const unsuppressed = newCandidates.filter((item) => !suppressions.has(item));
    const removed = [...baseline].filter((item) => !current.has(item)).sort();
    const findings = [...baselineExtensionValidation.findings, ...reviewed.findings];
    if (!policy || policy.contract !== CONTRACT) findings.push(finding("DRIFT_POLICY_INVALID", "critical", `Drift policy must use ${CONTRACT}.`));
    for (const extensionFingerprint of extensionBaseline) {
      if (policyBaseline.has(extensionFingerprint)) findings.push(finding("BASELINE_EXTENSION_REDUNDANT", "medium", "Baseline extension fingerprint already exists in the canonical baseline.", { fingerprint: extensionFingerprint }));
      if (allSuppressions.some((item) => item?.fingerprint === extensionFingerprint)) findings.push(finding("BASELINE_EXTENSION_SUPPRESSION_CONFLICT", "high", "A permanent baseline extension cannot also be represented as a temporary suppression.", { fingerprint: extensionFingerprint }));
    }
    for (const suppression of allSuppressions) if (!validSuppression(suppression)) findings.push(finding("INVALID_OR_EXPIRED_SUPPRESSION", "high", "Every suppression must have an owner, reason, fingerprint, and future expiry.", { fingerprint: suppression?.fingerprint || null }));
    findings.push(...checkAuthority(policy || {}, repositoryPolicy));
    findings.push(...checkContractScope(policy || {}, e2eContracts, [baselineExtensionPath]));
    findings.push(...checkSafety(report, manifest, policy || {}));
    for (const item of unsuppressed) findings.push(finding("NEW_CONFIGURATION_CANDIDATE_DRIFT", "high", "A new configuration candidate is not in the approved baseline, governed permanent baseline extension, or a valid suppression.", { fingerprint: item }));
    if ((policy?.fail_on_removed_candidates === true) && removed.length) findings.push(finding("REMOVED_CONFIGURATION_CANDIDATE_DRIFT", "medium", "A baseline candidate disappeared without an explicit baseline update.", { fingerprints: removed.slice(0, 50) }));
    const result = {
      contract: CONTRACT,
      schema_version: 1,
      ok: findings.length === 0,
      policy_path: policyPath,
      baseline_extension_path: baselineExtensionPath,
      current_candidate_count: current.size,
      baseline_candidate_count: baseline.size,
      baseline_extension_count: extensionBaseline.size,
      operational_binding_review_count: reviewed.fingerprints.length,
      new_candidate_count: newCandidates.length,
      suppressed_candidate_count: suppressed.length,
      removed_candidate_count: removed.length,
      current_fingerprint_sha256: sha256([...current].sort().join("\n")),
      findings,
      repository_mutation_executed: false,
      database_mutation_executed: false,
      production_activation_executed: false,
      secrets_included: false,
      manifest_safety: {
        migration_generation_allowed: manifest?.migration_generation_allowed === true,
        runtime_mutation_allowed: manifest?.runtime_mutation_allowed === true,
        secrets_included: manifest?.secrets_included === true,
      },
    };
    await mkdir(resolve(outputDir), { recursive: true });
    await writeFile(resolve(outputDir, "configuration-drift-guard.json"), `${JSON.stringify(result, null, 2)}\n`);
    await writeFile(resolve(outputDir, "configuration-drift-guard.md"), renderMarkdown(result));
    if (failOnDrift && !result.ok) process.exitCode = 2;
    return result;
  } finally { process.chdir(originalCwd); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv);
  const result = await runConfigurationDriftGuard({
    repositoryRoot: args.root || process.cwd(),
    policyPath: args.policy || DEFAULT_POLICY,
    baselineExtensionPath: args.baseline_extension || DEFAULT_BASELINE_EXTENSION,
    outputDir: args.output_dir || DEFAULT_OUTPUT_DIR,
    failOnDrift: Boolean(args.fail_on_drift),
  });
  process.stdout.write(`${JSON.stringify({ contract: result.contract, ok: result.ok, findings: result.findings.length, new_candidate_count: result.new_candidate_count, baseline_extension_count: result.baseline_extension_count, secrets_included: false }, null, 2)}\n`);
}
