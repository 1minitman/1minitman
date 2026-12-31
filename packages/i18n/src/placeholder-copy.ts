/**
 * The register of placeholder copy (P-0951, TRX-726; coordinator, 24 Dec 2026). Each key here has
 * plain English in the bundle so a member never sees a bare key, but the words are ours, not the
 * owner's: each is listed with the copy gap it waits on, and none may ship to production until the
 * owner's text replaces it (those gaps block production). Replacing a key's text removes it here.
 */
export const PLACEHOLDER_COPY = {
  // GAP-MOD02-10: 102 (P-1016, the console's own wording for API refusals; P-1056, A35's
  // fail-closed switch; P-1201, A27's audience and staff help; P-1208, A27's "No, then chat" count;
  // P-1203, A19's flagged store trials; P-1043, the export link's life, now at most an hour and set
  // by a key, so without a number; P-1209, A21's price warnings and approval notice; P-1207, A09's
  // orders; P-1225, A21's matrix step-up and refusals; P-1301, A19's unmatched-renewal refund
  // refusal; P-1311, A19's waiting payments and the refund's renewal check; P-1305, A19's purchases
  // flagged for review; P-1316, the job.failed notice's title and body; P-1323, A27's ticket from
  // feedback; English only)
  'admin.feedback.column_ticket': 'GAP-MOD02-10',
  'admin.feedback.open_ticket': 'GAP-MOD02-10',
  'admin.feedback.view_ticket': 'GAP-MOD02-10',
  'admin.feedback.ticket_exists': 'GAP-MOD02-10',
  'admin.notifications.job_failed_title': 'GAP-MOD02-10',
  'admin.notifications.job_failed_body': 'GAP-MOD02-10',
  'admin.billing.pending': 'GAP-MOD02-10',
  'admin.billing.pending_description': 'GAP-MOD02-10',
  'admin.billing.pending_column_waiting': 'GAP-MOD02-10',
  'admin.billing.pending_column_cause': 'GAP-MOD02-10',
  'admin.billing.pending_column_next': 'GAP-MOD02-10',
  'admin.billing.pending_cause_subscription_exists': 'GAP-MOD02-10',
  'admin.billing.pending_cause_subscription_changed': 'GAP-MOD02-10',
  'admin.billing.pending_cause_badge_unfulfilled': 'GAP-MOD02-10',
  'admin.billing.pending_cause_renewal_unmatched': 'GAP-MOD02-10',
  'admin.billing.pending_cause_other': 'GAP-MOD02-10',
  'admin.billing.pending_next_investigate': 'GAP-MOD02-10',
  'admin.billing.pending_next_refund': 'GAP-MOD02-10',
  'admin.billing.pending_investigate': 'GAP-MOD02-10',
  'admin.billing.pending_refund': 'GAP-MOD02-10',
  'admin.billing.pending_empty': 'GAP-MOD02-10',
  'admin.billing.refund_renewal_check_title': 'GAP-MOD02-10',
  'admin.billing.refund_renewal_check_body': 'GAP-MOD02-10',
  'admin.billing.refund_renewal_check_label': 'GAP-MOD02-10',
  'admin.billing.refund_renewal_check_required': 'GAP-MOD02-10',
  'admin.audit_export.link_life': 'GAP-MOD02-10',
  'admin.common.problem_already_decided': 'GAP-MOD02-10',
  'admin.common.problem_already_paid': 'GAP-MOD02-10',
  'admin.common.problem_already_requested': 'GAP-MOD02-10',
  'admin.common.problem_blocked': 'GAP-MOD02-10',
  'admin.common.problem_consent_missing': 'GAP-MOD02-10',
  'admin.common.problem_deletion_state': 'GAP-MOD02-10',
  'admin.common.problem_dependency_unavailable': 'GAP-MOD02-10',
  'admin.common.problem_entitlement': 'GAP-MOD02-10',
  'admin.common.problem_main_photo_required': 'GAP-MOD02-10',
  'admin.common.problem_nickname_unavailable': 'GAP-MOD02-10',
  'admin.common.problem_not_in_grace': 'GAP-MOD02-10',
  'admin.common.problem_not_rendered': 'GAP-MOD02-10',
  'admin.common.problem_onboarding_incomplete': 'GAP-MOD02-10',
  'admin.common.problem_payment_declined': 'GAP-MOD02-10',
  'admin.common.problem_permission': 'GAP-MOD02-10',
  'admin.common.problem_privacy_request_open': 'GAP-MOD02-10',
  'admin.common.problem_quota_exhausted': 'GAP-MOD02-10',
  'admin.common.problem_renewal_unmatched_review': 'GAP-MOD02-10',
  'admin.common.problem_restricted': 'GAP-MOD02-10',
  'admin.common.problem_store_billed': 'GAP-MOD02-10',
  'admin.common.problem_subscription_ending': 'GAP-MOD02-10',
  'admin.common.problem_subscription_exists': 'GAP-MOD02-10',
  'admin.common.problem_suspended': 'GAP-MOD02-10',
  'admin.common.problem_trial_already_used': 'GAP-MOD02-10',
  'admin.common.problem_verification_required': 'GAP-MOD02-10',
  'admin.common.problem_window_closed': 'GAP-MOD02-10',
  'admin.help.column_no_then_chat': 'GAP-MOD02-10',
  'admin.help.no_then_chat_value': 'GAP-MOD02-10',
  'admin.help.no_then_chat_note': 'GAP-MOD02-10',
  'admin.rate_limits.change_if_down': 'GAP-MOD02-10',
  'admin.rate_limits.column_if_down': 'GAP-MOD02-10',
  'admin.rate_limits.error_unchanged': 'GAP-MOD02-10',
  'admin.rate_limits.if_down_allow': 'GAP-MOD02-10',
  'admin.rate_limits.if_down_refuse': 'GAP-MOD02-10',
  // P-1201 (TRX-975): A27's audience and the console's staff help page (UIU-035)
  'admin.shell.shortcuts': 'GAP-MOD02-10',
  'admin.help.audience': 'GAP-MOD02-10',
  'admin.help.audience_member': 'GAP-MOD02-10',
  'admin.help.audience_staff': 'GAP-MOD02-10',
  'admin.help.audience_hint': 'GAP-MOD02-10',
  'admin.help.audience_republish': 'GAP-MOD02-10',
  'admin.staff_help.title': 'GAP-MOD02-10',
  'admin.staff_help.description': 'GAP-MOD02-10',
  'admin.staff_help.caption': 'GAP-MOD02-10',
  'admin.staff_help.column_article': 'GAP-MOD02-10',
  'admin.staff_help.column_language': 'GAP-MOD02-10',
  'admin.staff_help.column_reviewed': 'GAP-MOD02-10',
  'admin.staff_help.open': 'GAP-MOD02-10',
  'admin.staff_help.open_label': 'GAP-MOD02-10',
  'admin.staff_help.empty': 'GAP-MOD02-10',
  'admin.staff_help.load_failed': 'GAP-MOD02-10',
  'admin.staff_help.article': 'GAP-MOD02-10',
  'admin.staff_help.article_failed': 'GAP-MOD02-10',
  'admin.staff_help.not_found': 'GAP-MOD02-10',
  'admin.staff_help.steps': 'GAP-MOD02-10',
  'admin.staff_help.reviewed': 'GAP-MOD02-10',
  // P-1203 (TRX-977): A19's flagged store trials (GAP-MOD10-41)
  'admin.billing.column_trial_flag': 'GAP-MOD02-10',
  'admin.billing.trial_flag_any': 'GAP-MOD02-10',
  'admin.billing.trial_flag_trial_already_used': 'GAP-MOD02-10',
  'admin.billing.trial_flag_identity_unavailable': 'GAP-MOD02-10',
  'admin.billing.store_trial_flagged': 'GAP-MOD02-10',
  // P-1305 (TRX-1079): A19's purchases flagged for review (GAP-MOD10-101)
  'admin.billing.column_review_flag': 'GAP-MOD02-10',
  'admin.billing.review_flag_any': 'GAP-MOD02-10',
  'admin.billing.review_flag_verification_required': 'GAP-MOD02-10',
  // P-1209 (MOD-10-ADM-03): A21's "Not set" store id, lower-amount warning and approval notice
  'admin.plans.not_set': 'GAP-MOD02-10',
  'admin.plans.tbd_warning': 'GAP-MOD02-10',
  'admin.plans.lower_warning': 'GAP-MOD02-10',
  'admin.plans.approval_note': 'GAP-MOD02-10',
  'admin.plans.step_up_create': 'GAP-MOD02-10',
  'admin.plans.step_up_close': 'GAP-MOD02-10',
  // P-1207 (TRX-981): A09's last-active and nickname orders (GAP-MOD05-16)
  'admin.members.order_active_desc': 'GAP-MOD02-10',
  'admin.members.order_active_asc': 'GAP-MOD02-10',
  'admin.members.order_nickname_asc': 'GAP-MOD02-10',
  'admin.members.order_nickname_desc': 'GAP-MOD02-10',
  // P-1225 (TRX-999): A21's matrix step-up action, its over-the-limit warning and read-only refusal
  'admin.plans.step_up_matrix': 'GAP-MOD02-10',
  'admin.plans.editing_over': 'GAP-MOD02-10',
  'admin.plans.refused_read_only': 'GAP-MOD02-10',
  // GAP-MOD10-15: 26
  'compare.calls_audio_video': 'GAP-MOD10-15',
  'compare.discovery_incognito': 'GAP-MOD10-15',
  'compare.chat_full': 'GAP-MOD10-15',
  'compare.chat_message_effects': 'GAP-MOD10-15',
  'compare.chat_open_conversations': 'GAP-MOD10-15',
  'compare.chat_read_receipts': 'GAP-MOD10-15',
  'compare.chat_skip_intro': 'GAP-MOD10-15',
  'compare.direct_specs_per_week': 'GAP-MOD10-15',
  'compare.discovery_international': 'GAP-MOD10-15',
  'compare.discovery_international_countries': 'GAP-MOD10-15',
  'compare.discovery_rewind': 'GAP-MOD10-15',
  'compare.discovery_specs_per_day': 'GAP-MOD10-15',
  'compare.groups_own_max': 'GAP-MOD10-15',
  'compare.groups_post': 'GAP-MOD10-15',
  'compare.intro_one_minute': 'GAP-MOD10-15',
  'compare.likes_see_who': 'GAP-MOD10-15',
  'compare.likes_sort_filter': 'GAP-MOD10-15',
  'compare.media_clips_max': 'GAP-MOD10-15',
  'compare.media_photos_max': 'GAP-MOD10-15',
  'compare.presence_invisible': 'GAP-MOD10-15',
  'compare.profile_premium_sections': 'GAP-MOD10-15',
  'compare.react_like_somewhat': 'GAP-MOD10-15',
  'compare.safety_cross_border_briefing': 'GAP-MOD10-15',
  'compare.spotlight_priority': 'GAP-MOD10-15',
  'compare.spotlight_turns_per_week': 'GAP-MOD10-15',
  'compare.verification_carrier_check': 'GAP-MOD10-15',
  // GAP-MOD09-94: 9
  'sanction.abuse_rule': 'GAP-MOD09-94',
  'sanction.ban_evasion': 'GAP-MOD09-94',
  'sanction.chargeback': 'GAP-MOD09-94',
  'sanction.contact_details': 'GAP-MOD09-94',
  'sanction.fake_identity': 'GAP-MOD09-94',
  'sanction.harassment': 'GAP-MOD09-94',
  'sanction.inappropriate_photos': 'GAP-MOD09-94',
  'sanction.money_request': 'GAP-MOD09-94',
  'sanction.offline_behaviour': 'GAP-MOD09-94',
  // GAP-MOD09-47: 4
  'age_check.age_unclear': 'GAP-MOD09-47',
  'age_check.possible_minor': 'GAP-MOD09-47',
  'reason.age_check.age_unclear': 'GAP-MOD09-47',
  'reason.age_check.possible_minor': 'GAP-MOD09-47',
  // GAP-MOD02-15: 30
  'badge.fix.face_not_clear': 'GAP-MOD02-15',
  'badge.not_approved.other': 'GAP-MOD02-15',
  'badge.not_approved.photo_mismatch': 'GAP-MOD02-15',
  'reason.badge_fix.face_not_clear': 'GAP-MOD02-15',
  'help.cta.get_badge': 'GAP-MOD02-15',
  'help.cta.plan_billing': 'GAP-MOD02-15',
  'ncat.daily': 'GAP-MOD02-15',
  'ncat.service': 'GAP-MOD02-15',
  'opt.comms_style': 'GAP-MOD02-15',
  'opt.faith': 'GAP-MOD02-15',
  'opt.faith_practice': 'GAP-MOD02-15',
  'opt.kids_have': 'GAP-MOD02-15',
  'opt.love_language': 'GAP-MOD02-15',
  'opt.traits': 'GAP-MOD02-15',
  'q.comms_style': 'GAP-MOD02-15',
  'q.diet': 'GAP-MOD02-15',
  'q.drink': 'GAP-MOD02-15',
  'q.education': 'GAP-MOD02-15',
  'q.exercise': 'GAP-MOD02-15',
  'q.faith': 'GAP-MOD02-15',
  'q.faith_practice': 'GAP-MOD02-15',
  'q.genotype': 'GAP-MOD02-15',
  'q.love_language': 'GAP-MOD02-15',
  'q.sleep': 'GAP-MOD02-15',
  'q.smoke': 'GAP-MOD02-15',
  'q.work': 'GAP-MOD02-15',
  'opt.drink.prefer_not': 'GAP-MOD02-15',
  'opt.kids.prefer_not': 'GAP-MOD02-15',
  'opt.kids_want.prefer_not': 'GAP-MOD02-15',
  'opt.smoke.prefer_not': 'GAP-MOD02-15',
  // GAP-MOD10-120: 18 (P-1083, the invoice PDF's wording; ours, not the owner's)
  'invoice.billedVia.app_store': 'GAP-MOD10-120',
  'invoice.billedVia.flutterwave': 'GAP-MOD10-120',
  'invoice.billedVia.google_play': 'GAP-MOD10-120',
  'invoice.credit': 'GAP-MOD10-120',
  'invoice.date': 'GAP-MOD10-120',
  'invoice.kind.purchase': 'GAP-MOD10-120',
  'invoice.kind.renewal': 'GAP-MOD10-120',
  'invoice.kind.trial_conversion': 'GAP-MOD10-120',
  'invoice.kind.upgrade': 'GAP-MOD10-120',
  'invoice.number': 'GAP-MOD10-120',
  'invoice.paidThrough': 'GAP-MOD10-120',
  'invoice.product.black_badge': 'GAP-MOD10-120',
  'invoice.product.gold_monthly': 'GAP-MOD10-120',
  'invoice.product.premium_monthly': 'GAP-MOD10-120',
  'invoice.regNo': 'GAP-MOD10-120',
  'invoice.subtotal': 'GAP-MOD10-120',
  'invoice.title': 'GAP-MOD10-120',
  'invoice.total': 'GAP-MOD10-120',
  // GAP-MOD15-35: 7 (P-1084, the website's own wording: meta description, image alts, landmark labels;
  // P-1175, the maintenance time's zone pattern "{time} WAT (UTC+1), {day}")
  'site.banner.until_time': 'GAP-MOD15-35',
  'site.footer.navLabel': 'GAP-MOD15-35',
  'site.header.homeLabel': 'GAP-MOD15-35',
  'site.header.navLabel': 'GAP-MOD15-35',
  'site.home.description': 'GAP-MOD15-35',
  'site.home.image1Alt': 'GAP-MOD15-35',
  'site.home.image2Alt': 'GAP-MOD15-35',
  // GAP-MOD10-121: 4 (P-1090, the billing web app's own wording: service status and title)
  'web.status.checking': 'GAP-MOD10-121',
  'web.status.running': 'GAP-MOD10-121',
  'web.status.unreachable': 'GAP-MOD10-121',
  'web.title': 'GAP-MOD10-121',
  // P-1242 (TRX-1016; coordinator, 29 Dec 2026: the register is the owner's whole view of
  // placeholder copy, so the billing web app's older copy gaps join it)
  // GAP-MOD10-59: 2 (P-1285, TRX-1059: a web downgrade ends the paid plan at the period end and the
  // member then chooses the lower plan; the old "<plan> starts on <date>" promised an automatic
  // switch that does not happen. Coordinator, 30 Dec 2026: placeholders must at least be truthful)
  'web.billing.manage.lower': 'GAP-MOD10-59',
  'web.billing.manage.lowerDone': 'GAP-MOD10-59',
  // GAP-MOD10-108: 104 (P-0903 onwards, the billing web app's member wording, `web.billing.*`;
  // en only)
  'web.billing.badge.alreadyPaid': 'GAP-MOD10-108',
  'web.billing.badge.closed': 'GAP-MOD10-108',
  'web.billing.badge.due': 'GAP-MOD10-108',
  'web.billing.badge.fix': 'GAP-MOD10-108',
  'web.billing.badge.pay': 'GAP-MOD10-108',
  'web.billing.badge.priceAtCheckout': 'GAP-MOD10-108',
  'web.billing.badge.review': 'GAP-MOD10-108',
  'web.billing.badge.steps': 'GAP-MOD10-108',
  'web.billing.badge.title': 'GAP-MOD10-108',
  'web.billing.badge.verified': 'GAP-MOD10-108',
  'web.billing.banner.active': 'GAP-MOD10-108',
  'web.billing.banner.cancelled': 'GAP-MOD10-108',
  'web.billing.banner.grace': 'GAP-MOD10-108',
  'web.billing.banner.onHold': 'GAP-MOD10-108',
  'web.billing.banner.switching': 'GAP-MOD10-108',
  'web.billing.banner.trial': 'GAP-MOD10-108',
  'web.billing.card': 'GAP-MOD10-108',
  'web.billing.cardNoExpiry': 'GAP-MOD10-108',
  'web.billing.change.amountNote': 'GAP-MOD10-108',
  'web.billing.change.credit': 'GAP-MOD10-108',
  'web.billing.change.current': 'GAP-MOD10-108',
  'web.billing.change.declined': 'GAP-MOD10-108',
  'web.billing.change.ending': 'GAP-MOD10-108',
  'web.billing.change.equation': 'GAP-MOD10-108',
  'web.billing.change.pay': 'GAP-MOD10-108',
  'web.billing.change.renews': 'GAP-MOD10-108',
  'web.billing.change.storeBilled': 'GAP-MOD10-108',
  'web.billing.change.title': 'GAP-MOD10-108',
  'web.billing.change.unavailable': 'GAP-MOD10-108',
  'web.billing.history.charged': 'GAP-MOD10-108',
  'web.billing.history.empty': 'GAP-MOD10-108',
  'web.billing.history.more': 'GAP-MOD10-108',
  'web.billing.history.receipt': 'GAP-MOD10-108',
  'web.billing.history.receiptNotFound': 'GAP-MOD10-108',
  'web.billing.history.receiptPreparing': 'GAP-MOD10-108',
  'web.billing.history.title': 'GAP-MOD10-108',
  'web.billing.kind.chargeback': 'GAP-MOD10-108',
  'web.billing.kind.chargeback_reversal': 'GAP-MOD10-108',
  'web.billing.kind.purchase': 'GAP-MOD10-108',
  'web.billing.kind.refund': 'GAP-MOD10-108',
  'web.billing.kind.renewal': 'GAP-MOD10-108',
  'web.billing.kind.trial_conversion': 'GAP-MOD10-108',
  'web.billing.kind.upgrade': 'GAP-MOD10-108',
  'web.billing.manage.cancel': 'GAP-MOD10-108',
  'web.billing.manage.cancelled': 'GAP-MOD10-108',
  'web.billing.manage.declined': 'GAP-MOD10-108',
  'web.billing.manage.ending': 'GAP-MOD10-108',
  'web.billing.manage.keepNote': 'GAP-MOD10-108',
  'web.billing.manage.keepPlan': 'GAP-MOD10-108',
  'web.billing.manage.kept': 'GAP-MOD10-108',
  'web.billing.manage.lowerConfirm': 'GAP-MOD10-108',
  'web.billing.manage.notInGrace': 'GAP-MOD10-108',
  'web.billing.manage.nothingToKeep': 'GAP-MOD10-108',
  'web.billing.manage.open': 'GAP-MOD10-108',
  'web.billing.manage.retry': 'GAP-MOD10-108',
  'web.billing.manage.retryButton': 'GAP-MOD10-108',
  'web.billing.manage.storeBilled': 'GAP-MOD10-108',
  'web.billing.manage.title': 'GAP-MOD10-108',
  'web.billing.manage.unavailable': 'GAP-MOD10-108',
  'web.billing.notOpen': 'GAP-MOD10-108',
  'web.billing.offer.badgeFirst': 'GAP-MOD10-108',
  'web.billing.offer.exists': 'GAP-MOD10-108',
  'web.billing.offer.perMonth': 'GAP-MOD10-108',
  'web.billing.offer.priceNotSet': 'GAP-MOD10-108',
  'web.billing.offer.start': 'GAP-MOD10-108',
  'web.billing.offer.stepsFirst': 'GAP-MOD10-108',
  'web.billing.offer.title': 'GAP-MOD10-108',
  'web.billing.offer.unavailable': 'GAP-MOD10-108',
  'web.billing.plan.current': 'GAP-MOD10-108',
  'web.billing.plan.title': 'GAP-MOD10-108',
  'web.billing.return.checkAgain': 'GAP-MOD10-108',
  'web.billing.return.confirming': 'GAP-MOD10-108',
  'web.billing.return.declined': 'GAP-MOD10-108',
  'web.billing.return.home': 'GAP-MOD10-108',
  'web.billing.return.notFound': 'GAP-MOD10-108',
  'web.billing.return.paid': 'GAP-MOD10-108',
  'web.billing.return.paidPlan': 'GAP-MOD10-108',
  'web.billing.return.slow': 'GAP-MOD10-108',
  'web.billing.return.title': 'GAP-MOD10-108',
  'web.billing.return.tryAgain': 'GAP-MOD10-108',
  'web.billing.status.disputed': 'GAP-MOD10-108',
  'web.billing.status.failed': 'GAP-MOD10-108',
  'web.billing.status.partially_refunded': 'GAP-MOD10-108',
  'web.billing.status.pending': 'GAP-MOD10-108',
  'web.billing.status.refunded': 'GAP-MOD10-108',
  'web.billing.status.requires_action': 'GAP-MOD10-108',
  'web.billing.status.succeeded': 'GAP-MOD10-108',
  'web.billing.step.career': 'GAP-MOD10-108',
  'web.billing.step.international': 'GAP-MOD10-108',
  'web.billing.step.lifestyle': 'GAP-MOD10-108',
  'web.billing.step.media': 'GAP-MOD10-108',
  'web.billing.step.preferences': 'GAP-MOD10-108',
  'web.billing.step.safety_briefing': 'GAP-MOD10-108',
  'web.billing.store.manage': 'GAP-MOD10-108',
  'web.billing.store.note': 'GAP-MOD10-108',
  'web.billing.title': 'GAP-MOD10-108',
  'web.billing.trial.keep': 'GAP-MOD10-108',
  'web.billing.trial.keepNote': 'GAP-MOD10-108',
  'web.billing.trial.start': 'GAP-MOD10-108',
  'web.billing.trial.unavailable': 'GAP-MOD10-108',
  'web.billing.trial.used': 'GAP-MOD10-108',
  'web.billing.via.app_store': 'GAP-MOD10-108',
  'web.billing.via.flutterwave': 'GAP-MOD10-108',
  'web.billing.via.google_play': 'GAP-MOD10-108',
  // GAP-MOD10-111: 2 (P-0905, the Free and Premium taglines the plan cards show)
  'plan.free.tagline': 'GAP-MOD10-111',
  'plan.premium.tagline': 'GAP-MOD10-111',
  // GAP-MOD03-83: 5 (MOD-03-WEB-01a, the web sign-in's provisional lines: the device step,
  // sign-out, the landing's status line, the non-text code line and the voice channel)
  'auth.channel.voice': 'GAP-MOD03-83',
  'auth.enterCode.sent': 'GAP-MOD03-83',
  'web.auth.confirmDevice.body': 'GAP-MOD03-83',
  'web.auth.signOut': 'GAP-MOD03-83',
  'web.auth.status.useApp': 'GAP-MOD03-83',
  // GAP-MOD03-85: 1 (MOD-03-WEB-01b, the reset's "signed in on this device" line)
  'web.auth.passwordUpdated.body': 'GAP-MOD03-85',
  // GAP-MOD03-86: 2 (MOD-03-WEB-01c, the web app's Google and Apple sign-in built from the mobile
  // boards; coordinator, 29 Dec 2026: member-facing wording that is not board text is a placeholder)
  'web.auth.link.note': 'GAP-MOD03-86',
  'web.auth.notLinked.body': 'GAP-MOD03-86',
  // GAP-STD17-05: 17 (P-1085, the singular forms of member-facing counts, ours: "1 member",
  // "1 day"; the plural wording is the existing copy)
  'as1.cleared.creditDays': 'GAP-STD17-05',
  'as1.side.sentWithin': 'GAP-STD17-05',
  'billing.lapse.tally.photos': 'GAP-STD17-05',
  'billing.lapse.tally.photos.any': 'GAP-STD17-05',
  'billing.lapse.tally.clips': 'GAP-STD17-05',
  'billing.lapse.tally.clips.any': 'GAP-STD17-05',
  'billing.lapse.tally.conversations': 'GAP-STD17-05',
  'billing.lapse.tally.conversations.any': 'GAP-STD17-05',
  'billing.trial.offerDays': 'GAP-STD17-05',
  'chat.image.countLabel': 'GAP-STD17-05',
  'deck.openingSoon.waiting': 'GAP-STD17-05',
  'filters.count.aboutSpecs': 'GAP-STD17-05',
  'groups.memberCount': 'GAP-STD17-05',
  'h6.appeal.sentWithin': 'GAP-STD17-05',
  'likesFilter.applyCount': 'GAP-STD17-05',
  'pm1.upload.refused.too_long_seconds': 'GAP-STD17-05',
  'requests.daysLeftCount': 'GAP-STD17-05',
  // GAP-MOD10-122: 22 (P-1110, the words when the app offers no web purchase or payment link;
  // P-1341, BL1's "Restore purchases" and its three outcomes, P5 and GD5's pay states, and the
  // Premium trial offer)
  'billing.purchase.unavailable': 'GAP-MOD10-122',
  'billing.payment.manageOnWeb': 'GAP-MOD10-122',
  'billing.restore': 'GAP-MOD10-122',
  'billing.restore.requested': 'GAP-MOD10-122',
  'billing.restore.alreadyRequested': 'GAP-MOD10-122',
  'billing.restore.storeFailed': 'GAP-MOD10-122',
  'billing.pay.price': 'GAP-MOD10-122',
  'billing.pay.renews': 'GAP-MOD10-122',
  'billing.pay.buy': 'GAP-MOD10-122',
  'billing.pay.tryAgain': 'GAP-MOD10-122',
  'billing.pay.pending': 'GAP-MOD10-122',
  'billing.pay.declined': 'GAP-MOD10-122',
  'billing.pay.network': 'GAP-MOD10-122',
  'billing.pay.otherAccount': 'GAP-MOD10-122',
  'billing.pay.confirming': 'GAP-MOD10-122',
  'billing.pay.slow': 'GAP-MOD10-122',
  'billing.pay.offline': 'GAP-MOD10-122',
  'billing.pay.done': 'GAP-MOD10-122',
  'billing.pay.planFallback': 'GAP-MOD10-122',
  'billing.pay.trial': 'GAP-MOD10-122',
  'billing.pay.startTrial': 'GAP-MOD10-122',
  'billing.trial.start': 'GAP-MOD10-122',
  // GAP-MOD16-68: 2 (P-1111, the legal viewer's version and effective-date lines)
  'legal.version': 'GAP-MOD16-68',
  'legal.versionEffective': 'GAP-MOD16-68',
  // GAP-MOD03-118: 1 (P-1184, the notice for changes a sign-out deleted unsent)
  'offline.dropped.signOut': 'GAP-MOD03-118',
  // GAP-MOD07-52: 6 (P-1189, D17's DISCOVERY rows: the section, Show distance and Incognito)
  'settings.discovery': 'GAP-MOD07-52',
  'settings.showDistance': 'GAP-MOD07-52',
  'settings.showDistanceHint': 'GAP-MOD07-52',
  'settings.incognito': 'GAP-MOD07-52',
  'settings.incognitoHint': 'GAP-MOD07-52',
  'settings.incognitoGold': 'GAP-MOD07-52',
  // GAP-MOD03-119: 2 (P-1186, D17's data saver switch: its label and hint)
  'settings.dataSaver': 'GAP-MOD03-119',
  'settings.dataSaverHint': 'GAP-MOD03-119',
  // GAP-MOD15-38: 1 (P-1179, W08's line on how many photos a shared story includes)
  'w08.photos': 'GAP-MOD15-38',
  // GAP-MOD08-70: 4 (P-1192, the microphone primer before the system prompt and Open Settings after a
  // refusal, in PM8, D9 and MF2)
  'voice.primer.body': 'GAP-MOD08-70',
  'voice.primer.allow': 'GAP-MOD08-70',
  'voice.primer.notNow': 'GAP-MOD08-70',
  'voice.openSettings': 'GAP-MOD08-70',
  // GAP-STD03-08: 1 (P-1274, screen-reader labels across modules under STD-03: H3's numbered
  // screenshot Remove)
  'h3.shots.removeLabel': 'GAP-STD03-08',
  // GAP-MOD03-121: 6 (P-1308, D17's ACCESSIBILITY section: the 1-Minute Intro length, P-1276)
  'settings.accessibility': 'GAP-MOD03-121',
  'settings.introTime': 'GAP-MOD03-121',
  'settings.introTimeHint': 'GAP-MOD03-121',
  'settings.introTime.standard': 'GAP-MOD03-121',
  'settings.introTime.extended': 'GAP-MOD03-121',
  'settings.introTime.untimed': 'GAP-MOD03-121',
  // GAP-MOD00-101: 3 (P-1335, a refusal's words when the answer carries no reference or no wait:
  // `error.internal`, `error.bad_response` and `error.device_unavailable` name `{request_id}`, and
  // `error.rate_limited` names `{seconds}`)
  'common.problemNoRef': 'GAP-MOD00-101',
  'common.badResponseNoRef': 'GAP-MOD00-101',
  'common.rateLimitedNoWait': 'GAP-MOD00-101',
} as const satisfies Record<string, PlaceholderGap>;

/** The copy gaps a placeholder may wait on. */
export type PlaceholderGap =
  | 'GAP-MOD10-15'
  | 'GAP-MOD09-94'
  | 'GAP-MOD09-47'
  | 'GAP-MOD02-15'
  // P-1085: plural forms of member-facing counts, raised by api-coordinator on 26 Dec 2026.
  | 'GAP-STD17-05'
  // P-1110: in-app purchase unavailable wording, raised by api-coordinator on 26 Dec 2026.
  | 'GAP-MOD10-122'
  // P-1111: the legal viewer's version lines, raised by api-coordinator on 28 Dec 2026.
  | 'GAP-MOD16-68'
  // P-1184: the sign-out's unsent-changes notice, raised by api-coordinator on 28 Dec 2026.
  | 'GAP-MOD03-118'
  // P-1189: D17's DISCOVERY rows, raised by api-coordinator on 28 Dec 2026.
  | 'GAP-MOD07-52'
  // P-1186: D17's data saver switch, raised by api-coordinator on 28 Dec 2026.
  | 'GAP-MOD03-119'
  // P-1179: W08's story photos line, raised by api-coordinator on 28 Dec 2026.
  | 'GAP-MOD15-38'
  // P-1192: the microphone primer and Open Settings, raised by api-coordinator on 28 Dec 2026.
  | 'GAP-MOD08-70'
  // P-1274: screen-reader labels across modules, ruled by api-coordinator on 29 Dec 2026.
  | 'GAP-STD03-08'
  // P-1016: the console's own wording (English only), ruled by api-coordinator on 25 Dec 2026.
  | 'GAP-MOD02-10'
  // P-1083: the invoice PDF's wording, ruled by api-coordinator on 26 Dec 2026.
  | 'GAP-MOD10-120'
  // P-1084: the website's own wording, ruled by api-coordinator on 26 Dec 2026.
  | 'GAP-MOD15-35'
  // P-1090: the billing web app's own wording, ruled by api-coordinator on 26 Dec 2026.
  | 'GAP-MOD10-121'
  // P-1242: the billing web app's older copy gaps, ruled by api-coordinator on 29 Dec 2026.
  | 'GAP-MOD10-108'
  | 'GAP-MOD10-59'
  | 'GAP-MOD10-111'
  | 'GAP-MOD03-83'
  | 'GAP-MOD03-85'
  | 'GAP-MOD03-86'
  // P-1308: D17's ACCESSIBILITY section, raised by api-coordinator on 30 Dec 2026.
  | 'GAP-MOD03-121'
  // P-1335: a refusal's words with no reference or no wait, ruled by api-coordinator on 30 Dec 2026.
  | 'GAP-MOD00-101';
