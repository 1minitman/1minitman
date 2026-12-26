import {
  Button,
  Checkbox,
  DataTable,
  Field,
  Notice,
  SegmentedControl,
  TextArea,
  TextInput,
  Timeline,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames } from '../access/rbac-queries';
import { ErrorSummary, ReasonField, SentNotices, useSent } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { actionLabel } from '../lib/approvals';
import { actorText } from '../lib/audit';
import {
  createBody,
  DESCRIPTION,
  flagDraft,
  flagErrors,
  FLAG_PLATFORMS,
  newFlagDraft,
  patchBody,
  platformLabel,
  type FlagDraft,
  type FlagField,
  type FlagOverride,
} from '../lib/flags';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { dataTableLabels } from '../lib/labels';
import { shortId } from '../lib/rbac';
import {
  flagOverridesQuery,
  flagRefusal,
  isStepUpCancelled,
  useFlagHistory,
  useFlagRequests,
  useFlagWrite,
  type FlagRead,
} from './flag-queries';
import { FlagPendingNotices } from './flag-ui';

// Board A31b, the flag editor (MOD-02-ADM-01a), for a new flag and for one that exists. Every
// send is a request a second admin approves (GAP-MOD02-18). The key is set once; whether a flag
// is a kill switch is chosen only when it is made (GAP-MOD02-22, GAP-MOD02-46). Member role
// rules have no field: they are shown and sent back as they are (GAP-MOD02-47). The board's
// audience estimate is left out (GAP-MOD02-42); the history shows for `audit.read` only
// (GAP-MOD02-43); overrides show the member's short id, not a name (GAP-MOD02-45).

type RuleKind = 'platforms' | 'version' | 'countries';
const RULE_KINDS: readonly RuleKind[] = ['platforms', 'version', 'countries'];
const RULE_LABEL = {
  platforms: 'admin.flags.rule_field_platforms',
  version: 'admin.flags.rule_field_version',
  countries: 'admin.flags.rule_field_countries',
} as const;
const RULE_OP = {
  platforms: 'admin.flags.op_any_of',
  version: 'admin.flags.op_from_to',
  countries: 'admin.flags.op_is',
} as const;

const shownRules = (draft: FlagDraft): RuleKind[] =>
  RULE_KINDS.filter((kind) =>
    kind === 'platforms'
      ? draft.platforms.length > 0
      : kind === 'version'
        ? draft.versionMin !== '' || draft.versionMax !== ''
        : draft.countries.trim() !== '',
  );

const FIELD_ID: Record<FlagField, string> = {
  key: 'flag-key',
  description: 'flag-description',
  rollout: 'flag-rollout',
  countries: 'flag-countries',
  version: 'flag-version-min',
  reason: 'flag-reason',
};

export function FlagEditor({ read, onDone }: { read?: FlagRead; onDone: () => void }) {
  const mode = read ? 'edit' : 'create';
  // P-1016 (A9): the draft is made from the read it started from, and sent with that read's
  // `ETag`. When the flag changes meanwhile (a 412, or a newer read), the draft is kept, Send is
  // blocked, and "Load the latest" starts again from the newer read, the reason kept, as the
  // catalogue editor does. A newer `ETag` is never sent under an older draft.
  const [base, setBase] = useState(read);
  const [refused, setRefused] = useState(false);
  const stale = refused || (read !== undefined && base !== undefined && read.etag !== base.etag);
  const flag = base?.flag;
  const write = useFlagWrite();
  const toast = useToast();
  const navigate = useNavigate();
  const { sent, add } = useSent();
  const { names } = useAdminNames();
  const { pendingFor, onlyMine } = useFlagRequests();
  const [draft, setDraft] = useState<FlagDraft>(() => (flag ? flagDraft(flag) : newFlagDraft()));
  const [rules, setRules] = useState<RuleKind[]>(() => shownRules(draft));
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { scopeRef: summaryScope, focusInvalid } = useInvalidSubmit<HTMLDivElement>();
  const errors = flagErrors(draft, mode);
  const body = flag ? patchBody(draft, flag) : undefined;
  const unchanged = flag !== undefined && body === undefined;
  const errorOf = (field: FlagField) => {
    const found = errors.find((error) => error.field === field);
    return tried && found ? t(found.message) : undefined;
  };
  const change = (next: Partial<FlagDraft>) => setDraft((current) => ({ ...current, ...next }));
  const unused = RULE_KINDS.filter((kind) => !rules.includes(kind));
  const removeRule = (kind: RuleKind) => {
    setRules(rules.filter((item) => item !== kind));
    if (kind === 'platforms') change({ platforms: [] });
    if (kind === 'version') change({ versionMin: '', versionMax: '' });
    if (kind === 'countries') change({ countries: '' });
  };

  const loadLatest = () => {
    if (!read) return;
    const next = { ...flagDraft(read.flag), reason: draft.reason };
    setBase(read);
    setDraft(next);
    setRules(shownRules(next));
    setRefused(false);
  };

  const submit = () => {
    setTried(true);
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    if (unchanged || stale) return;
    const request =
      flag && base && body
        ? ({ op: 'change', flag, etag: base.etag, body } as const)
        : ({ op: 'create', body: createBody(draft) } as const);
    write.mutate(request, {
      onSuccess: (outcome) => {
        if (!('sent' in outcome)) return;
        add([outcome.sent]);
        setTried(false);
        change({ reason: '' });
        if (mode === 'create') {
          void navigate({ to: '/platform/flags' });
        }
      },
      onError: (failure) => {
        if (isStepUpCancelled(failure)) return;
        if (problemOf(failure).reason === 'precondition_failed') {
          setRefused(true);
          return;
        }
        toast.show({ tone: 'error', message: flagRefusal(failure) });
      },
    });
  };

  const shownErrors = tried
    ? errors.map((error) => ({ id: FIELD_ID[error.field], message: t(error.message) }))
    : [];
  const waiting = flag ? pendingFor(flag.key) : [];

  return (
    <div ref={summaryScope} className="flex flex-col gap-6" data-testid="flag.editor">
      <SentNotices sent={sent} />
      {stale ? (
        <div data-testid="flag.stale">
          <Notice
            tone="error"
            title={t('admin.flags.changed_title')}
            action={
              <Button variant="secondary" onClick={loadLatest} data-testid="flag.reload">
                {t('admin.catalogues.load_latest')}
              </Button>
            }
          >
            {t('admin.flags.changed_body')}
          </Notice>
        </div>
      ) : null}
      <FlagPendingNotices requests={waiting} names={names} onlyMine={onlyMine} />
      <ErrorSummary errors={shownErrors} focused />

      <Field
        id={FIELD_ID.key}
        label={t('admin.flags.field_key')}
        requirement={mode === 'create' ? t('admin.common.required') : undefined}
        required={mode === 'create'}
        hint={t('admin.flags.key_hint')}
        error={errorOf('key')}
      >
        {(control) => (
          <TextInput
            {...control}
            value={draft.key}
            readOnly={mode === 'edit'}
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            onChange={(event) => change({ key: event.target.value })}
            data-testid="flag.key"
          />
        )}
      </Field>

      <Field
        id={FIELD_ID.description}
        label={t('admin.flags.field_description')}
        requirement={t('admin.common.required')}
        required
        error={errorOf('description')}
        counter={{ value: draft.description, max: DESCRIPTION.max }}
      >
        {(control) => (
          <TextArea
            {...control}
            rows={2}
            value={draft.description}
            onChange={(event) => change({ description: event.target.value })}
            data-testid="flag.description"
          />
        )}
      </Field>

      <SegmentedControl
        label={t('admin.flags.field_status')}
        options={[
          { value: 'on', label: t('admin.flags.status_on') },
          { value: 'off', label: t('admin.flags.status_off') },
        ]}
        value={draft.enabled ? 'on' : 'off'}
        onChange={(value) => change({ enabled: value === 'on' })}
        data-testid="flag.status"
      />

      <Field
        id={FIELD_ID.rollout}
        label={t('admin.flags.field_rollout')}
        hint={t('admin.flags.rollout_hint')}
        error={errorOf('rollout')}
      >
        {(control) => (
          <span className="flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              aria-label={t('admin.flags.rollout_slider')}
              value={Number(draft.rollout) || 0}
              onChange={(event) => change({ rollout: event.target.value })}
              className="w-64 accent-fg"
              data-testid="flag.rollout-slider"
            />
            <TextInput
              {...control}
              inputMode="numeric"
              value={draft.rollout}
              frameClassName="w-20"
              onChange={(event) => change({ rollout: event.target.value })}
              data-testid="flag.rollout"
            />
            <span aria-hidden>%</span>
          </span>
        )}
      </Field>

      <fieldset className="flex flex-col gap-3" data-testid="flag.rules">
        <legend className="mb-2 font-bold">{t('admin.flags.rules_title')}</legend>
        {rules.length === 0 && draft.roles.length === 0 ? (
          <p className="text-fg-2">{t('admin.flags.rules_everyone')}</p>
        ) : null}
        {rules.map((kind) => (
          <div
            key={kind}
            className="flex flex-wrap items-start gap-3 rounded-sm border border-border p-3"
            data-testid={`flag.rule.${kind}`}
          >
            <span className="w-32 font-bold">{t(RULE_LABEL[kind])}</span>
            <span className="w-24 text-fg-2">{t(RULE_OP[kind])}</span>
            <span className="min-w-64 flex-1">
              {kind === 'platforms' ? (
                <span className="flex flex-wrap gap-4">
                  {FLAG_PLATFORMS.map((platform) => (
                    <label key={platform} className="flex items-center gap-2">
                      <Checkbox
                        checked={draft.platforms.includes(platform)}
                        onChange={(event) =>
                          change({
                            platforms: event.target.checked
                              ? [...draft.platforms, platform]
                              : draft.platforms.filter((item) => item !== platform),
                          })
                        }
                        data-testid={`flag.platform.${platform}`}
                      />
                      {platformLabel(platform)}
                    </label>
                  ))}
                </span>
              ) : kind === 'version' ? (
                <span className="flex flex-wrap gap-3">
                  <Field
                    id={FIELD_ID.version}
                    label={t('admin.flags.version_from')}
                    error={errorOf('version')}
                  >
                    {(control) => (
                      <TextInput
                        {...control}
                        value={draft.versionMin}
                        placeholder="1.3.0"
                        frameClassName="w-32"
                        onChange={(event) => change({ versionMin: event.target.value })}
                        data-testid="flag.version-min"
                      />
                    )}
                  </Field>
                  <Field
                    id="flag-version-max"
                    label={t('admin.flags.version_to')}
                    hint={t('admin.flags.version_hint')}
                  >
                    {(control) => (
                      <TextInput
                        {...control}
                        value={draft.versionMax}
                        frameClassName="w-32"
                        onChange={(event) => change({ versionMax: event.target.value })}
                        data-testid="flag.version-max"
                      />
                    )}
                  </Field>
                </span>
              ) : (
                <Field
                  id={FIELD_ID.countries}
                  label={t('admin.flags.countries_label')}
                  hint={t('admin.flags.countries_hint')}
                  error={errorOf('countries')}
                >
                  {(control) => (
                    <TextInput
                      {...control}
                      value={draft.countries}
                      placeholder="NG"
                      frameClassName="w-64"
                      onChange={(event) => change({ countries: event.target.value })}
                      data-testid="flag.countries"
                    />
                  )}
                </Field>
              )}
            </span>
            <Button
              variant="ghost"
              size="compact"
              onClick={() => removeRule(kind)}
              data-testid={`flag.remove-rule.${kind}`}
            >
              {t('admin.flags.remove_rule', { field: t(RULE_LABEL[kind]) })}
            </Button>
          </div>
        ))}
        {draft.roles.length > 0 ? (
          <Notice title={t('admin.flags.roles_kept', { value: draft.roles.join(', ') })} />
        ) : null}
        {unused.length > 0 ? (
          <span className="flex flex-wrap gap-2">
            {unused.map((kind) => (
              <Button
                key={kind}
                variant="secondary"
                size="compact"
                onClick={() => setRules([...rules, kind])}
                data-testid={`flag.add-rule.${kind}`}
              >
                {`${t('admin.flags.add_rule')}: ${t(RULE_LABEL[kind])}`}
              </Button>
            ))}
          </span>
        ) : null}
      </fieldset>

      {mode === 'create' ? (
        <div className="flex flex-col gap-1">
          <SegmentedControl
            label={t('admin.flags.kill_switch_choice')}
            options={[
              { value: 'no', label: t('admin.flags.kill_switch_option_no') },
              { value: 'yes', label: t('admin.flags.kill_switch_option_yes') },
            ]}
            value={draft.isKillSwitch ? 'yes' : 'no'}
            onChange={(value) => change({ isKillSwitch: value === 'yes' })}
            data-testid="flag.kill-switch"
          />
          <p className="text-fg-2">{t('admin.flags.kill_switch_create_hint')}</p>
        </div>
      ) : (
        <p data-testid="flag.kill-switch-text">
          <span className="font-bold">{t('admin.flags.field_kill')}</span>{' '}
          {t(flag?.is_kill_switch ? 'admin.flags.kill_switch_yes' : 'admin.flags.kill_switch_no')}
        </p>
      )}

      <ReasonField
        id={FIELD_ID.reason}
        value={draft.reason}
        onChange={(reason) => change({ reason })}
        error={errorOf('reason')}
      />

      <div className="flex flex-col gap-2">
        <span className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onDone} data-testid="flag.cancel">
            {t('admin.common.cancel')}
          </Button>
          <Button onClick={submit} disabled={write.isPending || stale} data-testid="flag.send">
            {t('admin.flags.send')}
          </Button>
        </span>
        <p className="text-fg-2" data-testid="flag.send-why">
          {tried && unchanged
            ? t('admin.flags.nothing_changed')
            : tried && errors.length > 0
              ? t('admin.flags.send_fix')
              : t('admin.flags.send_why')}
        </p>
      </div>

      {flag ? <Overrides flagKey={flag.key} /> : null}
      {flag ? <History flagKey={flag.key} /> : null}
    </div>
  );
}

/** Member overrides, read-only here: they are set from the member's page (GAP-MOD02-45). */
function Overrides({ flagKey }: { flagKey: string }) {
  const query = useQuery(flagOverridesQuery(flagKey));
  const rows = query.data ?? [];
  return (
    <section className="flex flex-col gap-2" data-testid="flag.overrides">
      <h2 className="font-bold">{t('admin.flags.overrides_title')}</h2>
      {rows.length === 0 ? (
        <p className="text-fg-2">{t('admin.flags.overrides_empty')}</p>
      ) : (
        <DataTable
          caption={t('admin.flags.overrides_title')}
          columns={[
            {
              id: 'member',
              header: t('admin.flags.column_member'),
              priority: true,
              cell: (row: FlagOverride) => (
                <span className="font-mono" title={row.user_id}>
                  {shortId(row.user_id)}
                </span>
              ),
            },
            {
              id: 'value',
              header: t('admin.flags.column_value'),
              cell: (row: FlagOverride) =>
                t(row.enabled ? 'admin.flags.status_on' : 'admin.flags.status_off'),
            },
            {
              id: 'reason',
              header: t('admin.flags.column_reason'),
              cell: (row: FlagOverride) => row.reason ?? '',
            },
            {
              id: 'set',
              header: t('admin.flags.column_set'),
              cell: (row: FlagOverride) => formatDayTime(row.created_at),
            },
          ]}
          rows={rows}
          getRowId={(row) => row.user_id}
          getRowLabel={(row) => row.user_id}
          labels={dataTableLabels<FlagOverride>(rows.length)}
        />
      )}
    </section>
  );
}

/** The flag's changes from the audit log, for `audit.read` holders only (GAP-MOD02-43). */
function History({ flagKey }: { flagKey: string }) {
  const { allowed, query } = useFlagHistory(flagKey);
  if (!allowed) return null;
  const items = query.data?.items ?? [];
  return (
    <section className="flex flex-col gap-2" data-testid="flag.history">
      <h2 className="font-bold">{t('admin.flags.history_title')}</h2>
      {query.isError ? (
        <p className="text-fg-2">{t('admin.flags.history_failed')}</p>
      ) : items.length === 0 ? (
        <p className="text-fg-2">{query.isPending ? '' : t('admin.flags.history_empty')}</p>
      ) : (
        <Timeline
          label={t('admin.flags.history_title')}
          events={items.map((entry) => ({
            id: entry.id,
            title: actionLabel(entry.action),
            actor: actorText(entry),
            time: formatDayTime(entry.created_at),
            dateTime: entry.created_at,
          }))}
        />
      )}
    </section>
  );
}
