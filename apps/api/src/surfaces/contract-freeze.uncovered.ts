// Built operations no test requests yet (MOD-19-QA-01b, P-0599; GAP-MOD19-10), as found by
// contract-freeze.test-support.ts: a path counts only inside a request call. Shrink-only both ways:
// contract-freeze.test.ts fails when an uncovered operation is missing here, and when a listed one
// is requested by a test (remove it). Empty before the release candidate (GAP-MOD19-10). An
// operation tested through a path built in a variable shows here too: request it with a literal or
// a template the scan reads.
export const UNCOVERED_OPERATIONS: readonly string[] = [];
