/*
 * The named events of MOD-18 §3.5 (v1.0 collection, ruling R17), registered exactly as listed.
 * Standard `<screen>.view` and `<screen>.error` events are not listed here: `catalogue.ts` makes
 * them for every screen of the registry. A trigger cites the plan row that names the event; where
 * no row does, it is null until the owning module sets it (GAP-MOD18-16).
 */
import type { ModuleId } from './modules';

export type ActionEventSource = {
  readonly name: string;
  readonly owner: ModuleId;
  readonly trigger: string | null;
};

/** Member-app events, `screen.action`. */
export const ACTION_EVENTS = [
  { name: 'e1.email.submit', owner: 'MOD-03', trigger: null },
  { name: 'e2.code.verify', owner: 'MOD-03', trigger: null },
  { name: 'c1.birthday.confirm', owner: 'MOD-03', trigger: null },
  { name: 'c8.onboarding.complete', owner: 'MOD-03', trigger: null },
  { name: 'l1.signin.submit', owner: 'MOD-03', trigger: null },
  { name: 'x1.lockout.view', owner: 'MOD-03', trigger: null },
  { name: 'pm6.answer.not_me', owner: 'MOD-03', trigger: null },
  {
    name: 'p1.answers.save',
    owner: 'MOD-04',
    trigger: 'Sent with `PUT /v1/me/answers` (MOD-04 plan §4.1).',
  },
  {
    name: 'p3.preferences.save',
    owner: 'MOD-04',
    trigger: 'Sent with `PUT /v1/me/preferences` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm1.media.reorder',
    owner: 'MOD-04',
    trigger: 'Sent with `PATCH /v1/me/media/order` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm2.upload.start',
    owner: 'MOD-04',
    trigger: 'Sent with `POST /v1/media/upload-url` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm2.media.main',
    owner: 'MOD-04',
    trigger: 'Sent with `PUT /v1/me/media/main` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm2.media.delete',
    owner: 'MOD-04',
    trigger: 'Sent with `DELETE /v1/me/media/` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm2.media.undo',
    owner: 'MOD-04',
    trigger: 'Sent with `POST /v1/me/media/` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm2.review.request',
    owner: 'MOD-04',
    trigger: 'Sent with `POST /v1/media/` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm3.profile.save',
    owner: 'MOD-04',
    trigger: 'Sent with `PATCH /v1/me/profile` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm3.nickname.save',
    owner: 'MOD-04',
    trigger: 'Sent with `PUT /v1/me/nickname` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm8.prompt.save',
    owner: 'MOD-04',
    trigger: 'Sent with `PUT /v1/me/prompts/` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm8.prompt.remove',
    owner: 'MOD-04',
    trigger: 'Sent with `DELETE /v1/me/prompts/` (MOD-04 plan §4.1).',
  },
  {
    name: 'pm8.prompt.undo',
    owner: 'MOD-04',
    trigger: 'Sent with `POST /v1/me/prompts/` (MOD-04 plan §4.1).',
  },
  {
    name: 'as1.side.send',
    owner: 'MOD-05',
    trigger: 'Sent with `POST /v1/appeals` (MOD-05 plan §4.1).',
  },
  {
    name: 'b1.code.send',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/verification/phone/start` (MOD-06 plan §4.1).',
  },
  {
    name: 'b2.code.verify',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/verification/phone/confirm` (MOD-06 plan §4.1).',
  },
  {
    name: 'b3.consent.grant',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/consents` (MOD-06 plan §4.1).',
  },
  {
    name: 'b5.session.start',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/verification/liveness/session` (MOD-06 plan §4.1).',
  },
  {
    name: 'b5.result.pass',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/verification/liveness/result` (MOD-06 plan §4.1).',
  },
  {
    name: 'b5.result.fail',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/verification/liveness/result` (MOD-06 plan §4.1).',
  },
  {
    name: 'b5.manual_review',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/verification/liveness/result` (MOD-06 plan §4.1).',
  },
  {
    name: 'b7.vibes.save',
    owner: 'MOD-06',
    trigger: 'Sent with `PUT /v1/me/vibes` (MOD-06 plan §4.1).',
  },
  {
    name: 'b9.submit',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/badge/submit` (MOD-06 plan §4.1).',
  },
  {
    name: 'b10.fix.submit',
    owner: 'MOD-06',
    trigger: 'Sent with `POST /v1/badge/fix` (MOD-06 plan §4.1).',
  },
  {
    name: 'pm4.consent.withdraw',
    owner: 'MOD-06',
    trigger: 'Sent with `DELETE /v1/me/verification/face` (MOD-06 plan §4.1).',
  },
  {
    name: 'd1.deck.view',
    owner: 'MOD-07',
    trigger: 'Sent with `GET /v1/discovery/deck?tab=&cursor` (MOD-07 plan §4.1).',
  },
  {
    name: 'd1.reaction.like',
    owner: 'MOD-07',
    trigger: 'Sent with `POST /v1/reactions` (MOD-07 plan §4.1).',
  },
  {
    name: 'd1.reaction.somewhat',
    owner: 'MOD-07',
    trigger: 'Sent with `POST /v1/reactions` (MOD-07 plan §4.1).',
  },
  {
    name: 'd1.reaction.pass',
    owner: 'MOD-07',
    trigger: 'Sent with `POST /v1/reactions` (MOD-07 plan §4.1).',
  },
  {
    name: 'd1.reaction.undo',
    owner: 'MOD-07',
    trigger: 'Sent with `POST /v1/reactions/undo` (MOD-07 plan §4.1).',
  },
  {
    name: 'd1.reaction.rewind',
    owner: 'MOD-07',
    trigger: 'Sent with `POST /v1/reactions/rewind` (MOD-07 plan §4.1).',
  },
  {
    name: 'd1f.count',
    owner: 'MOD-07',
    trigger: 'Sent with `GET /v1/discovery/count` (MOD-07 plan §4.1).',
  },
  {
    name: 'd7f.apply',
    owner: 'MOD-07',
    trigger: 'Sent with `PUT /v1/me/likes-filter` (MOD-07 plan §4.1).',
  },
  {
    name: 'd2.status.set',
    owner: 'MOD-07',
    trigger: 'Sent with `PUT /v1/me/status` (MOD-07 plan §4.1).',
  },
  { name: 'd4.hide', owner: 'MOD-07', trigger: 'Sent with `POST /v1/specs/` (MOD-07 plan §4.1).' },
  {
    name: 'mf6.opt_out',
    owner: 'MOD-07',
    trigger: 'Sent with `GET /v1/spotlight` (MOD-07 plan §4.1).',
  },
  {
    name: 'd5.intro.skip',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/intros/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd6.intro.open',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/intros/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd6.intro.send',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/intros/` (MOD-08 plan §4.1).',
  },
  {
    name: 'mf2.intro.send_voice',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/intros/` (MOD-08 plan §4.1).',
  },
  {
    name: 'mf3.decision.keep',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/intros/` (MOD-08 plan §4.1).',
  },
  {
    name: 'mf3.decision.move_on',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/intros/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd8.matches.view',
    owner: 'MOD-08',
    trigger: 'Sent with `GET /v1/matches` (MOD-08 plan §4.1).',
  },
  {
    name: 'd8.search',
    owner: 'MOD-08',
    trigger: 'Sent with `GET /v1/conversations/search?q` (MOD-08 plan §4.1).',
  },
  {
    name: 'd9.message.send',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/conversations/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd9.message.delete',
    owner: 'MOD-08',
    trigger: 'Sent with `DELETE /v1/messages/` (MOD-08 plan §4.1).',
  },
  { name: 'd9.reaction.set', owner: 'MOD-08', trigger: null },
  {
    name: 'd10.archive',
    owner: 'MOD-08',
    trigger: 'Sent with `PATCH /v1/conversations/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd10.mute',
    owner: 'MOD-08',
    trigger: 'Sent with `PATCH /v1/conversations/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd10.media.view',
    owner: 'MOD-08',
    trigger: 'Sent with `GET /v1/conversations/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd10.unmatch.confirm',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/matches/` (MOD-08 plan §4.1).',
  },
  {
    name: 'd11.direct_spec.send',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/direct-specs` (MOD-08 plan §4.1).',
  },
  {
    name: 'h7.request.accept',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/requests/` (MOD-08 plan §4.1).',
  },
  {
    name: 'h7.request.decline',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/requests/` (MOD-08 plan §4.1).',
  },
  {
    name: 'es6.shown',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/conversations/` (MOD-08 plan §4.1).',
  },
  {
    name: 'mf4.call.start',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/conversations/` (MOD-08 plan §4.1).',
  },
  {
    name: 'mf5.feedback.send',
    owner: 'MOD-08',
    trigger: 'Sent with `POST /v1/calls/` (MOD-08 plan §4.1).',
  },
  {
    name: 'h2.reports.view',
    owner: 'MOD-09',
    trigger: 'Sent with `GET /v1/me/reports` (MOD-09 plan §4.1).',
  },
  {
    name: 'h3.report.submit',
    owner: 'MOD-09',
    trigger: 'Sent with `POST /v1/reports` (MOD-09 plan §4.1).',
  },
  {
    name: 'h4.block.confirm',
    owner: 'MOD-09',
    trigger: 'Sent with `POST /v1/blocks` (MOD-09 plan §4.1).',
  },
  {
    name: 'h4.block.undo',
    owner: 'MOD-09',
    trigger: 'Sent with `DELETE /v1/blocks/` (MOD-09 plan §4.1).',
  },
  {
    name: 'h5.unblock',
    owner: 'MOD-09',
    trigger: 'Sent with `DELETE /v1/blocks/` (MOD-09 plan §4.1).',
  },
  {
    name: 'h6.appeal.submit',
    owner: 'MOD-09',
    trigger: 'Sent with `POST /v1/appeals` (MOD-05 plan §4.1).',
  },
  {
    name: 'p5.pay.start',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/flutterwave/subscription` (MOD-10 plan §4.1).',
  },
  {
    name: 'gd2.save',
    owner: 'MOD-10',
    trigger: 'Sent with `PUT /v1/me/international` (MOD-10 plan §4.1).',
  },
  {
    name: 'gd3.ack',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/me/safety-briefing/ack` (MOD-10 plan §4.1).',
  },
  {
    name: 'gd5.pay.start',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/flutterwave/subscription` (MOD-10 plan §4.1).',
  },
  {
    name: 'b9.pay.start',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/flutterwave/checkout` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl1.restore',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/restore` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl2.receipt.download',
    owner: 'MOD-10',
    trigger: 'Sent with `GET /v1/me/invoices/` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl3.change',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/flutterwave/subscription/change` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl3.cancel',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/flutterwave/subscription/cancel` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl5.card.update',
    owner: 'MOD-10',
    trigger:
      'Sent with `POST /v1/billing/flutterwave/subscription/payment-method` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl6.save',
    owner: 'MOD-10',
    trigger: 'Sent with `PUT /v1/me/lapse-choices` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl7.trial.start',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/trial/start` (MOD-10 plan §4.1).',
  },
  {
    name: 'bl7.trial.cancel',
    owner: 'MOD-10',
    trigger: 'Sent with `POST /v1/billing/trial/start` (MOD-10 plan §4.1).',
  },
  {
    name: 'c7.permission.granted',
    owner: 'MOD-11',
    trigger: 'Sent with `POST /v1/me/push-tokens` (MOD-11 plan §4.1).',
  },
  {
    name: 'c7.permission.denied',
    owner: 'MOD-11',
    trigger: 'Sent with `POST /v1/me/push-tokens` (MOD-11 plan §4.1).',
  },
  {
    name: 'd16.read_all',
    owner: 'MOD-11',
    trigger: 'Sent with `POST /v1/me/activity/read-all` (MOD-11 plan §4.1).',
  },
  {
    name: 'nt1.toggle',
    owner: 'MOD-11',
    trigger: 'Sent with `PUT /v1/me/notification-preferences` (MOD-11 plan §4.1).',
  },
  {
    name: 'd12.groups.view',
    owner: 'MOD-12',
    trigger: 'Sent with `GET /v1/groups?near&q&cursor` (MOD-12 plan §4.1).',
  },
  {
    name: 'd12.groups.search',
    owner: 'MOD-12',
    trigger: 'Sent with `GET /v1/groups?near&q&cursor` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13.room.view',
    owner: 'MOD-12',
    trigger: 'Sent with `GET /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13.group.join',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13.message.send',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13a.info.view',
    owner: 'MOD-12',
    trigger: 'Sent with `GET /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13a.group.edit',
    owner: 'MOD-12',
    trigger: 'Sent with `PATCH /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13a.group.mute',
    owner: 'MOD-12',
    trigger: 'Sent with `PUT /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13a.group.leave',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13a.group.delete',
    owner: 'MOD-12',
    trigger: 'Sent with `DELETE /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'd13a.invite.accept',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/group-invites/` (MOD-12 plan §4.1).',
  },
  { name: 'd13a.invite.decline', owner: 'MOD-12', trigger: null },
  {
    name: 'd13a.member.approve',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/groups/` (MOD-12 plan §4.1).',
  },
  { name: 'd13a.member.remove', owner: 'MOD-12', trigger: null },
  {
    name: 'gc3.invite.send',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/groups/` (MOD-12 plan §4.1).',
  },
  {
    name: 'gc4.group.create',
    owner: 'MOD-12',
    trigger: 'Sent with `POST /v1/groups` (MOD-12 plan §4.1).',
  },
  {
    name: 'ev2.venue.search',
    owner: 'MOD-13',
    trigger: 'Sent with `GET /v1/venues?q&near&category` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev3.meetup.send',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev4.meetup.view',
    owner: 'MOD-13',
    trigger: 'Sent with `GET /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev4.meetup.cancel',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev4.rsvp.going',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  { name: 'ev4.rsvp.maybe', owner: 'MOD-13', trigger: null },
  { name: 'ev4.rsvp.declined', owner: 'MOD-13', trigger: null },
  {
    name: 'ev4.time.suggest',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev5.checkin.ok',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev5.checkin.snooze',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev5.checkin.help',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'ev6.feedback.send',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/meetups/` (MOD-13 plan §4.1).',
  },
  {
    name: 'h2.help.request',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/safety/help` (MOD-13 plan §4.1).',
  },
  {
    name: 'lg4.contacts.view',
    owner: 'MOD-13',
    trigger: 'Sent with `GET /v1/me/trusted-contacts` (MOD-13 plan §4.1).',
  },
  {
    name: 'lg4.contact.add',
    owner: 'MOD-13',
    trigger: 'Sent with `POST /v1/me/trusted-contacts` (MOD-13 plan §4.1).',
  },
  {
    name: 'lg4.contact.remove',
    owner: 'MOD-13',
    trigger: 'Sent with `DELETE /v1/me/trusted-contacts/` (MOD-13 plan §4.1).',
  },
  {
    name: 'h1.search',
    owner: 'MOD-14',
    trigger: 'Sent with `GET /v1/help/articles?q` (MOD-14 plan §4.1).',
  },
  {
    name: 'h1a.article.vote',
    owner: 'MOD-14',
    trigger: 'Sent with `POST /v1/help/articles/` (MOD-14 plan §4.1).',
  },
  {
    name: 'h1b.ticket.open',
    owner: 'MOD-14',
    trigger: 'Sent with `POST /v1/support/tickets` (MOD-14 plan §4.1).',
  },
  {
    name: 'h1.feedback.send',
    owner: 'MOD-14',
    trigger: 'Sent with `POST /v1/feedback` (MOD-14 plan §4.1).',
  },
  {
    name: 'lg6.export.request',
    owner: 'MOD-16',
    trigger: 'Sent with `POST /v1/me/export` (MOD-16 plan §4.1).',
  },
  {
    name: 'lg6.sensitive.withdraw',
    owner: 'MOD-16',
    trigger: 'Sent with `PUT /v1/me/privacy/sensitive` (MOD-16 plan §4.1).',
  },
  {
    name: 'as3.deletion.confirm',
    owner: 'MOD-16',
    trigger: 'Sent with `POST /v1/me/deletion` (MOD-16 plan §4.1).',
  },
  {
    name: 'as5.account.keep',
    owner: 'MOD-16',
    trigger: 'Sent with `DELETE /v1/me/deletion` (MOD-16 plan §4.1).',
  },
] as const satisfies readonly ActionEventSource[];

/** Server events, `domain.action`, written by the API (TRX-041; GAP-MOD18-08). */
export const SERVER_EVENTS = [
  {
    name: 'trial.refused_duplicate',
    owner: 'MOD-10',
    trigger: 'Written by the API when a trial is refused as a duplicate [DDR B24].',
  },
] as const satisfies readonly ActionEventSource[];

export type WebsiteEventSource = {
  readonly name: string;
  readonly surface: 'site_client' | 'site_server';
  readonly owner: ModuleId;
};

/**
 * Website events [WEB §3.11], registered exactly as sourced. Client events go to PostHog after
 * Analytics consent (TRX-091); server events are counted from their own tables. The `offer_*`
 * events are off at launch (`offers.enabled`) and registered active (GAP-MOD18-16).
 */
export const WEBSITE_EVENTS = [
  { name: 'page_view', surface: 'site_client', owner: 'MOD-18' },
  { name: 'cta_get_app_click', surface: 'site_client', owner: 'MOD-18' },
  { name: 'qr_shown', surface: 'site_client', owner: 'MOD-18' },
  { name: 'app_link_open', surface: 'site_client', owner: 'MOD-18' },
  { name: 'faq_toggle', surface: 'site_client', owner: 'MOD-18' },
  { name: 'ring_demo_play', surface: 'site_client', owner: 'MOD-18' },
  { name: 'ring_demo_complete', surface: 'site_client', owner: 'MOD-18' },
  { name: 'plan_card_view', surface: 'site_client', owner: 'MOD-18' },
  { name: 'plan_compare_toggle', surface: 'site_client', owner: 'MOD-18' },
  { name: 'language_switch', surface: 'site_client', owner: 'MOD-18' },
  { name: 'theme_toggle', surface: 'site_client', owner: 'MOD-18' },
  { name: 'help_search', surface: 'site_client', owner: 'MOD-14' },
  { name: 'help_article_feedback', surface: 'site_client', owner: 'MOD-14' },
  { name: 'career_apply_started', surface: 'site_client', owner: 'MOD-18' },
  { name: 'story_view', surface: 'site_client', owner: 'MOD-18' },
  { name: 'story_share_started', surface: 'site_client', owner: 'MOD-18' },
  { name: 'social_click', surface: 'site_client', owner: 'MOD-18' },
  { name: 'banner_dismissed', surface: 'site_client', owner: 'MOD-02' },
  { name: 'cta_click', surface: 'site_client', owner: 'MOD-18' },
  { name: 'tel_click', surface: 'site_client', owner: 'MOD-18' },
  { name: 'store_redirect', surface: 'site_server', owner: 'MOD-15' },
  { name: 'qr_scan', surface: 'site_server', owner: 'MOD-15' },
  { name: 'waitlist_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'waitlist_confirmed', surface: 'site_server', owner: 'MOD-15' },
  { name: 'newsletter_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'newsletter_confirmed', surface: 'site_server', owner: 'MOD-15' },
  { name: 'newsletter_unsubscribed', surface: 'site_server', owner: 'MOD-15' },
  { name: 'career_application_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'investor_contact_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'contact_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'safety_report_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'consent_updated', surface: 'site_server', owner: 'MOD-15' },
  { name: 'http_404', surface: 'site_server', owner: 'MOD-15' },
  { name: 'http_500', surface: 'site_server', owner: 'MOD-15' },
  { name: 'offer_view', surface: 'site_client', owner: 'MOD-15' },
  { name: 'offer_claim_started', surface: 'site_client', owner: 'MOD-15' },
  { name: 'offer_claim_submitted', surface: 'site_server', owner: 'MOD-15' },
  { name: 'offer_claim_verified', surface: 'site_server', owner: 'MOD-15' },
  { name: 'offer_code_issued', surface: 'site_server', owner: 'MOD-15' },
  { name: 'offer_claim_rejected', surface: 'site_server', owner: 'MOD-15' },
  { name: 'offer_code_redeemed', surface: 'site_server', owner: 'MOD-15' },
] as const satisfies readonly WebsiteEventSource[];
