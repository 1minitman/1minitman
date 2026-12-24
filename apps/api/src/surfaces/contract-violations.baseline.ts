/**
 * The responses the API tests produce that break their route's contract today (GAP-MOD19-11,
 * P-0616, TRX-401), each with why it is listed. Key: surface, method, route template, status, and
 * the violation (`undeclared`, `body`, `schema:<path>` with array positions as `*`, or
 * `code:<code>`). Shrink-only both ways: a violation not listed fails the run, and so does a listed
 * one the run's tests reached without seeing (fixed: remove it). Each real mismatch is ruled on by
 * `api-coordinator` before a fix (P-0616 part b onwards).
 */
export const CONTRACT_VIOLATIONS: Record<string, string> = {};
