import { Button, Notice } from '@1minitman/ui-web';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { SentNotices, type SentRequest } from '../access/rbac-ui';
import { emptyDraft, type RuleDraft } from '../lib/abuse-rules';
import { t } from '../lib/i18n';
import { RuleForm } from '../safety/rule-editor';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A17 `/safety/rules/new` (MOD-09-ADM-04, P-0792; rules 28–30): a new abuse rule, sent
// for approval (abuse_rules.manage). It cannot be dry-run until it exists, which is once a second
// admin approves it (coordinator Q1, 22 Dec 2026; GAP-MOD09-90): the page says so.

export const Route = createFileRoute('/safety/rules/new')({ component: NewRule });

function NewRule() {
  const { holds } = useHolds();
  const [draft, setDraft] = useState<RuleDraft>(emptyDraft);
  const [sent, setSent] = useState<SentRequest[]>([]);
  const crumbs = [
    ...breadcrumbsFor('/safety/rules').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/safety/rules' },
    ),
    { label: t('admin.rules.new') },
  ];
  if (!holds('abuse_rules.manage')) {
    return (
      <>
        <PageHeader title={t('admin.rules.new')} crumbs={crumbs} />
        <div data-testid="rule.no_manage">
          <Notice tone="info" title={t('admin.rules.no_manage')} />
        </div>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title={t('admin.rules.new')}
        description={t('admin.rules.new_description')}
        crumbs={crumbs}
      />
      <SentNotices sent={sent} />
      {sent.length > 0 ? (
        <p className="mb-4" data-testid="rule.sent_back">
          <Button asChild variant="secondary" size="compact">
            <Link to="/safety/rules">{t('admin.rules.back')}</Link>
          </Button>
        </p>
      ) : null}
      <div className="mb-4" data-testid="rule.new_untested">
        <Notice tone="info" title={t('admin.rules.new_untested')} />
      </div>
      <div className="max-w-2xl">
        <RuleForm
          draft={draft}
          onDraft={setDraft}
          onSent={(request) => {
            setSent((list) => [request, ...list]);
            setDraft(emptyDraft());
          }}
        />
      </div>
    </>
  );
}
