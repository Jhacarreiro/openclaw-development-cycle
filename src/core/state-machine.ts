export const ACTIONS = [
  "status",
  "reconcile",
  "request_plan",
  "record_plan",
  "start_implementation",
  "stop_implementation",
  "answer_intervention",
  "resume_finalization",
  "recheck_verification",
  "run_final_validation",
  "evaluate_factory",
  "record_delivery",
  "request_final_validation",
  "record_final_validation",
  "start_corrections",
  "start_followup",
  "finalize_delivery",
  "close",
] as const;

export type DevelopmentCycleAction = (typeof ACTIONS)[number];

const ALWAYS_ALLOWED = new Set<DevelopmentCycleAction>(["status", "reconcile", "request_plan"]);

const ALLOWED_PHASES: Partial<Record<DevelopmentCycleAction, ReadonlySet<string>>> = {
  record_plan: new Set(["", "waiting_external_plan", "plan_ready_for_implementation"]),
  start_implementation: new Set(["plan_ready_for_implementation", "implementation_failed", "implementation_waiting_human"]),
  answer_intervention: new Set(["implementation_waiting_human"]),
  recheck_verification: new Set(["closed_partial"]),
  resume_finalization: new Set(["review_infrastructure_failed", "closed_partial"]),
  stop_implementation: new Set([
    "implementation_launched",
    "implementation_running",
    "implementation_failed",
    "implementation_waiting_human",
    "corrections_launched",
    "corrections_running",
    "corrections_failed",
  ]),
  evaluate_factory: new Set(["external_validation_passed", "factory_evaluation_failed"]),
  run_final_validation: new Set([
    "factory_evaluation_failed",
    "external_validation_passed",
    "waiting_final_validation",
    "final_validated",
    "council_validated",
    "repository_delivery_failed",
    "implementation_delivered",
    "corrections_completed",
    "external_validation_failed",
    "external_validation_needs_revision",
    "external_validation_stopped",
  ]),
  record_delivery: new Set(["implementation_launched", "implementation_running", "implementation_failed"]),
  request_final_validation: new Set([
    "council_validated",
    "implementation_delivered",
    "corrections_completed",
    "external_validation_passed",
  ]),
  record_final_validation: new Set(["waiting_final_validation"]),
  start_corrections: new Set(["needs_corrections", "council_review_needs_corrections"]),
  start_followup: new Set([""]),
  finalize_delivery: new Set([
    "review_infrastructure_failed",
    "final_validated",
    "final_revised",
    "needs_corrections",
    "implementation_failed",
    "corrections_failed",
    "council_review_needs_corrections",
    "council_review_failed",
    "council_validated",
    "council_review_waiting_human",
    "factory_evaluation_failed",
    "external_validation_failed",
    "external_validation_needs_revision",
    "external_validation_stopped",
    "stopped",
    "repository_delivery_failed",
  ]),
  close: new Set(["merged", "closed_success", "closed_partial", "closed_invalid"]),
};

export type TransitionCheck =
  | { ok: true; action: DevelopmentCycleAction; phase: string }
  | {
      ok: false;
      error: "invalid_phase_transition";
      action: DevelopmentCycleAction;
      phase: string;
      allowedPhases: string[];
    };

export function checkActionTransition(action: DevelopmentCycleAction, phaseInput: unknown): TransitionCheck {
  const phase = String(phaseInput ?? "");
  if (ALWAYS_ALLOWED.has(action)) return { ok: true, action, phase };

  const allowed = ALLOWED_PHASES[action] ?? new Set<string>();
  if (allowed.has(phase)) return { ok: true, action, phase };

  return {
    ok: false,
    error: "invalid_phase_transition",
    action,
    phase,
    allowedPhases: [...allowed].sort(),
  };
}
