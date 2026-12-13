import { createHash } from "node:crypto";

export type Criterion = { id: string; priority: "MUST" | "SHOULD"; description: string };
export type FactoryPolicy = {
  checks: Record<string, string>;
  allowedPaths: string[];
  risk: "low" | "standard" | "high";
  skipLowRiskCouncil: boolean;
  autoAccept: boolean;
  maxImplementations: number;
  maxEvaluations: number;
  maxElapsedSeconds: number;
  stageTimeoutSeconds: number;
  holdoutRatio: number;
  minimumScore: number;
};

export function sha256(data: string | Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

export function parseFunctionalSpecification(text: string) {
  if (Buffer.byteLength(text) > 65536 || text.includes("\0")) throw new Error("factory_spec_invalid_size");
  const sections = new Map<string, string[]>();
  let section = "";
  let fence = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const marker = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (marker && !fence) { fence = marker; continue; }
    if (fence) { if (line.startsWith(fence)) fence = ""; continue; }
    const heading = raw.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      section = heading[1].toLowerCase().replace(/^acceptance criteria$/, "acceptance");
      if (sections.has(section)) throw new Error("factory_duplicate_section");
      sections.set(section, []);
    } else if (line) {
      sections.get(section)?.push(line);
    }
  }
  for (const name of ["purpose", "actors", "behaviors", "constraints", "dependencies", "acceptance"]) {
    if (!sections.get(name)?.length) throw new Error("factory_spec_missing_" + name);
  }
  const criteria: Criterion[] = [];
  const ids = new Set<string>();
  for (const line of sections.get("acceptance")!) {
    if (/^Satisfaction Target:/i.test(line)) continue;
    const match = line.match(/^[-*]\s+\[([A-Z][A-Z0-9_-]{0,47})\]\s+(MUST|SHOULD)\s+(\S.*)$/);
    if (!match || ids.has(match[1])) throw new Error("factory_acceptance_invalid_or_duplicate");
    ids.add(match[1]);
    criteria.push({ id: match[1], priority: match[2] as Criterion["priority"], description: match[3] });
  }
  if (!criteria.some(c => c.priority === "MUST")) throw new Error("factory_mandatory_criterion_required");
  const targets = text.split(/\r?\n/).filter(line => /^Satisfaction Target:/i.test(line.trim()));
  const target = targets.length ? Number(targets[0].split(":")[1]) : 0;
  if (targets.length > 1 || (targets.length && (!/^Satisfaction Target:\s*(?:0\.\d{1,4}|1(?:\.0{1,4})?)$/i.test(targets[0].trim()) || target <= 0))) {
    throw new Error("factory_invalid_satisfaction_target");
  }
  return { criteria, target };
}

export function parseFactoryPolicy(input: unknown, criteria: Criterion[]): FactoryPolicy {
  const invalid = (field: string): never => { throw new Error("factory_policy_invalid_" + field); };
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("configuration");
  const raw = input as Record<string, unknown>;
  const defaults = {
    checks: {}, allowedPaths: [], risk: "standard", skipLowRiskCouncil: false, autoAccept: false,
    maxImplementations: 2, maxEvaluations: 3, maxElapsedSeconds: 14400, stageTimeoutSeconds: 600,
    holdoutRatio: 0.2, minimumScore: 0.9,
  };
  if (Object.keys(raw).some(key => !Object.hasOwn(defaults, key))) return invalid("unknown_option");
  const policy = { ...defaults, ...raw } as FactoryPolicy;
  if (!["low", "standard", "high"].includes(policy.risk)) return invalid("risk");
  if (typeof policy.skipLowRiskCouncil !== "boolean" || typeof policy.autoAccept !== "boolean") return invalid("decision");
  if (!Array.isArray(policy.allowedPaths) || !policy.allowedPaths.length || policy.allowedPaths.some(p =>
    typeof p !== "string" || !p.trim() || p !== p.trim() || /[\\\0\r\n*?]/.test(p)
    || p.replace(/\/$/, "").split("/").some(part => ["", ".", "..", ".git"].includes(part)))) return invalid("allowedPaths");
  if (!policy.checks || typeof policy.checks !== "object" || Array.isArray(policy.checks)) return invalid("checks");
  // Resolve the project default once. Only concrete approved IDs enter the contract.
  const checks: Record<string, string> = {};
  for (const [id, check] of Object.entries(policy.checks)) {
    if (typeof check !== "string" || !check.trim()) return invalid("checks");
    if (id === "*") continue;
    if (!criteria.some(c => c.id === id)) return invalid("checks");
    checks[id] = check;
  }
  for (const { id, priority } of criteria) {
    if (priority !== "MUST" || Object.hasOwn(checks, id)) continue;
    if (!Object.hasOwn(policy.checks, "*")) throw new Error("factory_missing_check_" + id);
    checks[id] = policy.checks["*"];
  }
  policy.checks = checks;
  for (const [key, cap] of [["maxImplementations", 10], ["maxEvaluations", 20], ["maxElapsedSeconds", 604800], ["stageTimeoutSeconds", 3600]] as const) {
    if (!Number.isSafeInteger(policy[key]) || policy[key] < 1 || policy[key] > cap) return invalid(key);
  }
  for (const key of ["holdoutRatio", "minimumScore"] as const) {
    if (!Number.isFinite(policy[key]) || policy[key] <= 0 || policy[key] > 1 || (key === "holdoutRatio" && policy[key] === 1)) return invalid(key);
  }
  return policy;
}

export type FactoryPreparation = {
  schemaVersion: 1;
  stage: "prepared";
  target: number;
  quality: "PASS" | "WARN";
  holdoutRatio: number;
  visibleIds: string[];
  holdoutIds: string[];
  hashes: Record<string, string>;
};

export function verifyPreparation(record: FactoryPreparation, specHash: string, target: number, ratio: number) {
  const partitions = [record?.visibleIds, record?.holdoutIds];
  if (record?.schemaVersion !== 1 || record.stage !== "prepared" || record.hashes?.["spec.md"] !== specHash ||
      record.target !== target || record.holdoutRatio !== ratio || !["PASS", "WARN"].includes(record.quality)
      || partitions.some(ids => !Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !/^[1-9]\d*$/.test(id)))
      || new Set(partitions.flat()).size !== partitions.flat().length) {
    throw new Error("factory_preparation_invalid");
  }
}

export function verifyEvaluation(record: any, preparation: FactoryPreparation, digest: string,
  expected: { root: string; base: string; head: string; fingerprint: string; changedFiles: string[] }, criteria: Criterion[]) {
  const checkout = record?.checkout;
  if (record?.schemaVersion !== 1 || record?.stage !== "evaluated" || record?.preparationSha256 !== digest ||
      checkout?.root !== expected.root || checkout.base !== expected.base || checkout.head !== expected.head ||
      checkout.fingerprint !== expected.fingerprint || !Array.isArray(checkout.changedFiles) ||
      JSON.stringify([...checkout.changedFiles].sort()) !== JSON.stringify([...expected.changedFiles].sort())) {
    throw new Error("factory_evaluation_identity_mismatch");
  }
  const remaining = new Set(preparation.holdoutIds);
  const failed = new Set<string>();
  let points = 0;
  if (!Array.isArray(record.holdouts)) throw new Error("factory_holdouts_missing");
  for (const item of record.holdouts) {
    if (!remaining.delete(item?.id) || !["PASS", "PARTIAL", "FAIL"].includes(item?.verdict) ||
      typeof item?.evidence !== "string" || !item.evidence.trim()) throw new Error("factory_holdout_invalid");
    // Only the approved identifier can leave the private evaluation.
    if (item.verdict !== "PASS") {
      const id = item.evidence.trim().match(/^\[([A-Z][A-Z0-9_-]*)\]/)?.[1];
      if (id) failed.add(id);
    }
    points += item.verdict === "PASS" ? 1 : item.verdict === "PARTIAL" ? 0.5 : 0;
  }
  if (remaining.size) throw new Error("factory_holdouts_missing");
  const s = record.scores;
  const target = preparation.target;
  const rate = points / preparation.holdoutIds.length;
  if (s?.satisfaction_target !== target || [s.behavior_coverage, s.constraint_adherence, s.quality, s.holdout_pass_rate, s.composite]
    .some(n => !Number.isFinite(n) || n < 0 || n > 1) || Math.abs(rate - s.holdout_pass_rate) > 1e-12) {
    throw new Error("factory_scores_invalid");
  }
  const score = Number((s.behavior_coverage * 0.4 + s.constraint_adherence * 0.2 + s.holdout_pass_rate * 0.25 + s.quality * 0.15).toPrecision(15));
  const verdict = score >= target ? "PASS" : score >= Number((target - 0.05).toPrecision(15)) ? "WARN" : "FAIL";
  if (Math.abs(score - s.composite) > 1e-12 || s.verdict !== verdict) throw new Error("factory_score_mismatch");
  const failedCriterionIds = criteria.filter(c => failed.has(c.id)).map(c => c.id);
  return { verdict, score, target, holdoutCount: preparation.holdoutIds.length, holdoutRate: rate,
    passed: verdict === "PASS" && rate === 1, ...(failedCriterionIds.length ? { failedCriterionIds } : {}) };
}
