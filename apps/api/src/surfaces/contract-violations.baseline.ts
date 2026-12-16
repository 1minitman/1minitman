/**
 * The responses the API tests produce that break their route's contract today (GAP-MOD19-11,
 * P-0616, TRX-401), each with why it is listed. Key: surface, method, route template, status, and
 * the violation (`undeclared`, `body`, `schema:<path>` with array positions as `*`, or
 * `code:<code>`). Shrink-only both ways: a violation not listed fails the run, and so does a listed
 * one the run's tests reached without seeing (fixed: remove it). Each real mismatch is ruled on by
 * `api-coordinator` before a fix (P-0616 part b onwards).
 */
export const CONTRACT_VIOLATIONS: Record<string, string> = {
  'admin GET /approvals 200 schema:items.*.payload.after':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'admin GET /approvals 200 schema:items.*.payload.before':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'admin GET /approvals 403 code:device_required':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem code device_required not declared for 403: contract gap',
  'admin GET /billing/disputes 403 schema:instance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin GET /billing/disputes 403 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin GET /billing/disputes 403 schema:status':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin GET /billing/disputes 403 schema:title':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin GET /billing/disputes 403 schema:type':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin GET /notifications 422 schema:errors.*.code':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'admin GET /spotlight 404 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 404 not declared: contract gap or test artefact',
  'admin PATCH /sanctions/reasons/{code} 409 code:illegal_state':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem code illegal_state not declared for 409: contract gap',
  'admin POST /abuse-rules/{id}/test 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'admin POST /auth/mfa/totp 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'admin POST /auth/recovery-code 403 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 403 not declared: contract gap or test artefact',
  'admin POST /billing/disputes/{id}/accept 403 schema:instance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/accept 403 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/accept 403 schema:status':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/accept 403 schema:title':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/accept 403 schema:type':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/evidence-pack 403 schema:instance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/evidence-pack 403 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/evidence-pack 403 schema:status':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/evidence-pack 403 schema:title':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/disputes/{id}/evidence-pack 403 schema:type':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/refunds 403 schema:instance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/refunds 403 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/refunds 403 schema:status':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/refunds 403 schema:title':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /billing/refunds 403 schema:type':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'admin POST /me/password 422 schema:errors.*.message':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'admin POST /saved-views 422 schema:errors.*.code':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member DELETE /me/push-tokens 400 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 400 not declared: contract gap or test artefact',
  'member DELETE /me/sessions/{id} 401 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member DELETE /messages/{id} 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member GET /config 200 schema:config':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:contacts':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:countries':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:flags':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:i18n':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:locales':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:maintenance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:oauth':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:sign_in':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.download_mb':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.latest':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.min_os_version':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.min_supported':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.release_notes_key':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.runtime_version':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /config 200 schema:update.store_url':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /conversations/{id}/media 200 schema:items.*.media_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /conversations/{id}/media 200 schema:items.*.message_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /conversations/{id}/media 503 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: unwired 503 not declared: contract gap',
  'member GET /conversations/{id}/messages 200 schema:items.*.attachments.*.id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /conversations/{id}/messages 200 schema:items.*.attachments.*.media_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /conversations/{id}/messages 200 schema:items.*.reactions.*.message_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /conversations/{id}/messages 503 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: unwired 503 not declared: contract gap',
  'member GET /legal/{kind} 200 schema:id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member GET /me/billing 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member GET /me/billing/history 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member GET /me/invoices/{id}/pdf 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member GET /meetups/{id} 422 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 422 not declared: contract gap or test artefact',
  'member PATCH /conversations/{id} 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member POST /auth/device/start 422 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/device/verify 422 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/logout 401 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/logout-others 401 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/password/login 422 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/password/reset/start 503 code:maintenance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: maintenance 503 not declared: contract gap',
  'member POST /auth/password/reset/start 503 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/reauth 503 code:maintenance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: maintenance 503 not declared: contract gap',
  'member POST /auth/reauth 503 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /auth/refresh 422 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /badge/fix 200 schema:application.id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /badge/submit 200 schema:application.id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /blocks 200 schema:undo_until':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /calls/{id}/answer 422 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 422 not declared: contract gap or test artefact',
  'member POST /calls/{id}/decline 422 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 422 not declared: contract gap or test artefact',
  'member POST /calls/{id}/end 422 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 422 not declared: contract gap or test artefact',
  'member POST /consents 201 schema:id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /conversations/{id}/read 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member POST /groups 201 schema:city_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:created_at':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:description':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:distance_km':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:icon_key':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:join_rule':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:max_members':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:member_count':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:my':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:name':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:owner_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:post_rule':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:rename_requested_at':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:review_note_key':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:rules':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:slug':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:topic':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /groups 201 schema:updated_at':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
  'member POST /intros/{id}/open 429 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: rate-limit 429 not declared on a rate-limited route: contract gap',
  'member POST /matches/{id}/unmatch 422 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 422 not declared: contract gap or test artefact',
  'member POST /me/media/{id}/restore 409 code:media_not_ready':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem code media_not_ready not declared for 409: contract gap',
  'member POST /me/security/sign-ins/{id}/answer 503 code:maintenance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: maintenance 503 not declared: contract gap',
  'member POST /me/security/sign-ins/{id}/answer 503 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /reports 401 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member POST /specs/{userId}/hide 422 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 422 not declared: contract gap or test artefact',
  'member PUT /me/password 503 code:maintenance':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: maintenance 503 not declared: contract gap',
  'member PUT /me/password 503 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'member PUT /me/settings 503 schema:request_id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: problem body from a test router without the request context (no request_id): likely harness',
  'none GET /health 404 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 404 not declared: contract gap or test artefact',
  'none GET /ready 404 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 404 not declared: contract gap or test artefact',
  'none GET /spotlight 404 undeclared':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: status 404 not declared: contract gap or test artefact',
  'public GET /legal/{kind}/versions 200 schema:versions.*.id':
    'measured 16 Dec 2026 (P-0616 part a); triage pending: 200/201 body differs from its schema: route or fixture',
};
