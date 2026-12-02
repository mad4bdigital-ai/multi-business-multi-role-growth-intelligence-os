import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverConfigurationCandidates } from "./maintenance-tools/configuration-candidate-discovery.mjs";
import { runConfigurationDriftGuard } from "./maintenance-tools/configuration-drift-guard.mjs";

const root = await mkdtemp(join(tmpdir(), "configuration-drift-guard-"));
try {
  await mkdir(join(root, ".github/workflows"), { recursive: true });
  await mkdir(join(root, ".changes/e2e"), { recursive: true });
  for (const outputName of ["initial", "drift", "extension", "unsafe-extension", "suppressed", "conflict", "expired", "scope"]) {
    await mkdir(join(root, ".artifacts", outputName), { recursive: true });
  }
  await mkdir(join(root, "docs/governance"), { recursive: true });
  await mkdir(join(root, "http-generic-api/runtime"), { recursive: true });
  await mkdir(join(root, "autopilot-portable-staging"), { recursive: true });
  await mkdir(join(root, "http-generic-api/scripts/maintenance-tools"), { recursive: true });
  await writeFile(join(root, "http-generic-api/runtime/example.js"), "const DEFAULT_TIMEOUT = 30;\n");
  await writeFile(
    join(root, "autopilot-portable-staging/Staging-Environment.ps1"),
    "'TOKEN_ENCRYPTION_KEY' = { New-StagingHexValue 32 }\n",
  );
  await writeFile(join(root, "docs/repository-inventory.json"), JSON.stringify({ schemaVersion: 1, generatedFrom: "git-index", deterministic: true, files: [{ path: "http-generic-api/runtime/example.js" }] }));
  await writeFile(join(root, ".github/repository-maintenance-tool-governance.json"), JSON.stringify({
    contract: "mad4b.repository-maintenance-tool-governance.v1",
    tools: {
      "configuration-candidate-discovery": { entrypoint: "http-generic-api/scripts/maintenance-tools/configuration-candidate-discovery.mjs", mode: "read_only", report_contract: "mad4b.configuration-candidate-discovery.v1" },
      "configuration-drift-guard": { entrypoint: "http-generic-api/scripts/maintenance-tools/configuration-drift-guard.mjs", mode: "read_only", report_contract: "mad4b.configuration-drift-guard.v1" },
    },
  }));
  const baselineExtensionPath = "docs/governance/configuration-drift-baseline-extensions.json";
  const e2e = {
    current_phase: "mvp",
    secrets_included: false,
    scope: { include: [
      ".changes/e2e/configuration-drift-guard-20260815.json",
      ".github/repository-maintenance-tool-governance.json",
      ".github/workflows/repository-tool-lifecycle-governance.yml",
      "docs/governance/configuration-drift-policy.json",
      baselineExtensionPath,
      "http-generic-api/scripts/maintenance-tools/configuration-drift-guard.mjs",
      "http-generic-api/scripts/maintenance-tools/configuration-candidate-discovery.mjs",
      "http-generic-api/scripts/test-configuration-drift-guard.mjs",
    ] },
  };
  await writeFile(join(root, ".changes/e2e/configuration-drift-guard-20260815.json"), JSON.stringify(e2e));
  await writeFile(join(root, ".github/workflows/repository-tool-lifecycle-governance.yml"), "read-only\n");
  await writeFile(join(root, "http-generic-api/scripts/maintenance-tools/configuration-drift-guard.mjs"), "read-only\n");
  await writeFile(join(root, "http-generic-api/scripts/maintenance-tools/configuration-candidate-discovery.mjs"), "read-only\n");
  await writeFile(join(root, "http-generic-api/scripts/test-configuration-drift-guard.mjs"), "test\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Drift Guard Test"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  const initial = await discoverConfigurationCandidates({ repositoryRoot: root, inventoryPath: "docs/repository-inventory.json", outputDir: ".artifacts/initial" });
  const powerShellCandidate = initial.candidates.find((candidate) =>
    candidate.path === "autopilot-portable-staging/Staging-Environment.ps1"
    && candidate.symbol === "TOKEN_ENCRYPTION_KEY"
  );
  assert.ok(powerShellCandidate, "canonical PowerShell secret generators must be discovered");
  assert.equal(powerShellCandidate.expression_kind, "powershell_secret_generator");
  assert.equal(powerShellCandidate.candidate_class, "secret_candidate");
  assert.equal(powerShellCandidate.secrets_included, false);
  assert.equal(powerShellCandidate.value_preview.includes("New-StagingHexValue 32"), true, "generator shape may be reported without a secret value");
  const baseline = initial.candidates.map((candidate) => [candidate.path, candidate.symbol, candidate.expression_kind, candidate.suggested_config_key].join("|")).sort();
  const policyPath = "docs/governance/configuration-drift-policy.json";
  const policy = {
    contract: "mad4b.configuration-drift-guard.v1",
    schema_version: 1,
    inventory_path: "docs/repository-inventory.json",
    baseline_fingerprints: baseline,
    max_existing_secret_candidates: initial.summary.secret_candidates,
    fail_on_removed_candidates: false,
    required_contract_paths: e2e.scope.include,
    suppressions: [],
    safety: { report_only: true, migration_generation_allowed: false, runtime_mutation_allowed: false, production_activation_allowed: false, secrets_included: false },
  };
  const extension = {
    contract: "mad4b.configuration-drift-baseline-extension.v1",
    schema_version: 1,
    entries: [],
    safety: { report_only: true, runtime_mutation_allowed: false, production_activation_allowed: false, secrets_included: false },
  };
  await writeFile(join(root, policyPath), `${JSON.stringify(policy, null, 2)}\n`);
  await writeFile(join(root, baselineExtensionPath), `${JSON.stringify(extension, null, 2)}\n`);
  execFileSync("git", ["add", "."], { cwd: root });

  const baselineResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/baseline", failOnDrift: true });
  assert.equal(baselineResult.ok, true);
  assert.equal(baselineResult.new_candidate_count, 0);
  assert.equal(baselineResult.baseline_extension_count, 0);

  await writeFile(join(root, "http-generic-api/runtime/example.js"), "const DEFAULT_TIMEOUT = 30;\nconst DEFAULT_RETRY = 3;\n");
  const driftResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/drift" });
  assert.equal(driftResult.ok, false);
  assert.ok(driftResult.findings.some((item) => item.code === "NEW_CONFIGURATION_CANDIDATE_DRIFT"));
  const retryFingerprint = "http-generic-api/runtime/example.js|DEFAULT_RETRY|literal_declaration|retry";

  extension.entries = [{
    fingerprint: retryFingerprint,
    owner: "repository-governance",
    reason: "permanent test-only CI governance input",
    lifecycle: "permanent",
    configuration_class: "ci_governance_input",
    contains_secret_value: false,
    grants_runtime_mutation: false,
    grants_production_activation: false,
  }];
  await writeFile(join(root, baselineExtensionPath), `${JSON.stringify(extension, null, 2)}\n`);
  const extensionResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/extension", failOnDrift: true });
  assert.equal(extensionResult.ok, true);
  assert.equal(extensionResult.baseline_extension_count, 1);
  assert.equal(extensionResult.suppressed_candidate_count, 0);

  extension.entries[0].grants_runtime_mutation = true;
  await writeFile(join(root, baselineExtensionPath), `${JSON.stringify(extension, null, 2)}\n`);
  const unsafeExtensionResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/unsafe-extension" });
  assert.equal(unsafeExtensionResult.ok, false);
  assert.ok(unsafeExtensionResult.findings.some((item) => item.code === "BASELINE_EXTENSION_ENTRY_UNSAFE"));

  extension.entries = [];
  await writeFile(join(root, baselineExtensionPath), `${JSON.stringify(extension, null, 2)}\n`);
  policy.suppressions = [{ fingerprint: retryFingerprint, owner: "owner@example.invalid", reason: "reviewed runtime retry setting", expires_at: "2099-01-01T00:00:00.000Z" }];
  await writeFile(join(root, policyPath), `${JSON.stringify(policy, null, 2)}\n`);
  const suppressedResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/suppressed", failOnDrift: true });
  assert.equal(suppressedResult.ok, true);
  assert.equal(suppressedResult.suppressed_candidate_count, 1);

  extension.entries = [{
    fingerprint: retryFingerprint,
    owner: "repository-governance",
    reason: "permanent test-only CI governance input",
    lifecycle: "permanent",
    configuration_class: "ci_governance_input",
    contains_secret_value: false,
    grants_runtime_mutation: false,
    grants_production_activation: false,
  }];
  await writeFile(join(root, baselineExtensionPath), `${JSON.stringify(extension, null, 2)}\n`);
  const conflictingResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/conflict" });
  assert.equal(conflictingResult.ok, false);
  assert.ok(conflictingResult.findings.some((item) => item.code === "BASELINE_EXTENSION_SUPPRESSION_CONFLICT"));

  extension.entries = [];
  await writeFile(join(root, baselineExtensionPath), `${JSON.stringify(extension, null, 2)}\n`);
  policy.suppressions[0].expires_at = "2020-01-01T00:00:00.000Z";
  await writeFile(join(root, policyPath), `${JSON.stringify(policy, null, 2)}\n`);
  const expiredResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/expired" });
  assert.equal(expiredResult.ok, false);
  assert.ok(expiredResult.findings.some((item) => item.code === "INVALID_OR_EXPIRED_SUPPRESSION"));
  assert.equal(JSON.stringify(expiredResult).includes("secret-raw-value"), false);

  policy.suppressions = [];
  const hashFile = async (file) => createHash("sha256").update(await readFile(join(root, file))).digest("hex");
  const refs = await Promise.all([
    ["contract", ".changes/e2e/configuration-drift-guard-20260815.json"],
    ["resolver", "http-generic-api/scripts/maintenance-tools/configuration-candidate-discovery.mjs"],
    ["regression", "http-generic-api/scripts/test-configuration-drift-guard.mjs"],
  ].map(async ([role, path]) => ({ role, path, sha256: await hashFile(path) })));
  const review = { fingerprint: retryFingerprint, candidate_class: "runtime_setting", source_sha256: await hashFile("http-generic-api/runtime/example.js"), owner: "test-review-owner", reason: "Synthetic source-bound operational review.", references: refs, contains_secret_value: false, grants_runtime_mutation: false, grants_production_activation: false };
  const evaluateReview = async (entries, name) => {
    policy.operational_binding_reviews = entries;
    await writeFile(join(root, policyPath), `${JSON.stringify(policy, null, 2)}\n`);
    return runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: `.artifacts/review-${name}` });
  };
  const reviewed = await evaluateReview([review], "valid");
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.operational_binding_review_count, 1);
  for (const [name, entries] of [
    ["source-drift", [{ ...review, source_sha256: "0".repeat(64) }]],
    ["contract-drift", [{ ...review, references: [{ ...refs[0], sha256: "0".repeat(64) }, ...refs.slice(1)] }]],
    ["wrong-class", [{ ...review, candidate_class: "secret_candidate" }]],
    ["unsafe", [{ ...review, grants_runtime_mutation: true }]],
    ["duplicate", [review, review]],
    ["missing-role", [{ ...review, references: refs.slice(1) }]],
    ["traversal", [{ ...review, references: [{ ...refs[0], path: "../outside.json" }, ...refs.slice(1)] }]],
    ["absent-candidate", [{ ...review, fingerprint: "missing|symbol|environment_reference|missing" }]],
  ]) {
    const denied = await evaluateReview(entries, name);
    assert.equal(denied.ok, false, name);
    assert.ok(denied.findings.some((item) => item.code === "OPERATIONAL_REVIEW_INVALID"), name);
  }
  policy.suppressions = [{ fingerprint: retryFingerprint, owner: "test-owner", reason: "test overlap", expires_at: "2099-01-01T00:00:00.000Z" }];
  const overlap = await evaluateReview([review], "overlap");
  assert.equal(overlap.ok, false);
  assert.ok(overlap.findings.some((item) => item.code === "OPERATIONAL_REVIEW_INVALID"));
  policy.suppressions = [];
  delete policy.operational_binding_reviews;

  const scopedE2e = JSON.parse(await readFile(join(root, ".changes/e2e/configuration-drift-guard-20260815.json"), "utf8"));
  scopedE2e.scope.include = scopedE2e.scope.include.filter((path) => path !== baselineExtensionPath);
  await writeFile(join(root, ".changes/e2e/configuration-drift-guard-20260815.json"), JSON.stringify(scopedE2e));
  policy.suppressions = [];
  policy.baseline_fingerprints = [...baseline, retryFingerprint];
  await writeFile(join(root, policyPath), `${JSON.stringify(policy, null, 2)}\n`);
  const finalResult = await runConfigurationDriftGuard({ repositoryRoot: root, policyPath, baselineExtensionPath, outputDir: ".artifacts/scope" });
  assert.equal(finalResult.ok, false);
  assert.ok(finalResult.findings.some((item) => item.code === "E2E_SCOPE_DRIFT" && item.path === baselineExtensionPath));

  console.log(JSON.stringify({ ok: true, contract: "mad4b.configuration-drift-guard-regression.v1", cases: 17, repository_mutation_executed: false, database_mutation_executed: false, secrets_included: false }));
} finally {
  await rm(root, { recursive: true, force: true });
}
