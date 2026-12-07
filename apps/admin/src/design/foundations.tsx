import {
  Button,
  Checkbox,
  Field,
  Select,
  Spinner,
  StatusBadge,
  TextArea,
  TextInput,
  TierBadge,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { SAMPLE_CATEGORIES } from './fixtures';
import { GallerySection, Specimen } from './section';

// Class names are written out in full so the style build can see them.
const SWATCHES = [
  ['bg', 'bg-bg'],
  ['surface', 'bg-surface'],
  ['sunken', 'bg-sunken'],
  ['raised', 'bg-raised'],
  ['inverse-bg', 'bg-inverse-bg'],
  ['fg', 'bg-fg'],
  ['fg-2', 'bg-fg-2'],
  ['fg-3', 'bg-fg-3'],
  ['border', 'bg-border'],
  ['border-strong', 'bg-border-strong'],
  ['error', 'bg-error'],
  ['success', 'bg-success'],
  ['warning', 'bg-warning'],
  ['info', 'bg-info'],
] as const;

const TYPE = [
  ['h1', 'text-h1'],
  ['h2', 'text-h2'],
  ['h3', 'text-h3'],
  ['title', 'text-title'],
  ['body', 'text-body'],
  ['body-sm', 'text-body-sm'],
  ['caption', 'text-caption'],
  ['label', 'text-label uppercase'],
] as const;

export const FoundationsSection = () => {
  const [slug, setSlug] = useState('Not Valid');
  const [note, setNote] = useState('');
  return (
    <GallerySection
      id="foundations"
      screen="A-A01a-Foundations"
      title={t('admin.design.foundations')}
    >
      <Specimen title={t('admin.design.colour')}>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          {SWATCHES.map(([name, className]) => (
            <li key={name}>
              <div className={`h-12 rounded-sm border border-border-strong ${className}`} />
              <code className="mt-1 block font-code text-caption">{name}</code>
            </li>
          ))}
        </ul>
      </Specimen>

      <Specimen title={t('admin.design.type')}>
        <dl className="grid grid-cols-[6rem_1fr] items-baseline gap-x-4 gap-y-2">
          {TYPE.map(([name, className]) => (
            <div key={name} className="contents">
              <dt className="font-code text-caption text-fg-2">{name}</dt>
              <dd className={className}>{t('admin.design.type_sample')}</dd>
            </div>
          ))}
        </dl>
      </Specimen>

      <Specimen title={t('admin.design.buttons')}>
        <div className="flex flex-wrap items-center gap-3">
          <Button data-testid="design.button.primary">{t('admin.design.button_primary')}</Button>
          <Button variant="secondary">{t('admin.design.button_secondary')}</Button>
          <Button variant="ghost">{t('admin.design.button_ghost')}</Button>
          <Button variant="destructive">{t('admin.design.button_destructive')}</Button>
          <Button variant="destructive-outline">
            {t('admin.design.button_destructive_outline')}
          </Button>
          <Button size="compact">{t('admin.design.button_primary')}</Button>
          <Button disabled>{t('admin.design.button_disabled')}</Button>
          <Button loading>{t('admin.design.button_loading')}</Button>
          <span role="status" className="inline-flex items-center gap-2 text-body-sm text-fg-2">
            <Spinner />
            {t('admin.common.loading')}
          </span>
        </div>
      </Specimen>

      <Specimen title={t('admin.design.badges')}>
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge form="solid">{t('admin.design.status_open')}</StatusBadge>
          <StatusBadge tone="success">{t('admin.design.status_active')}</StatusBadge>
          <StatusBadge tone="warning">{t('admin.design.status_pending')}</StatusBadge>
          <StatusBadge tone="error">{t('admin.design.status_banned')}</StatusBadge>
          <StatusBadge tone="info">{t('admin.design.status_note')}</StatusBadge>
          <StatusBadge form="dashed">{t('admin.design.status_draft')}</StatusBadge>
          <StatusBadge form="soft">{t('admin.design.status_archived')}</StatusBadge>
        </div>
      </Specimen>

      <Specimen title={t('admin.design.tiers')}>
        <div className="flex flex-wrap items-center gap-4">
          <TierBadge tier="basic">{t('admin.design.plan_free')}</TierBadge>
          <TierBadge tier="black-badge">{t('admin.design.plan_black_badge')}</TierBadge>
          <TierBadge tier="premium">{t('admin.design.plan_premium')}</TierBadge>
          <TierBadge tier="gold">{t('admin.design.plan_gold')}</TierBadge>
        </div>
      </Specimen>

      <Specimen title={t('admin.design.inputs')}>
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label={t('admin.design.field_title')}
            requirement={t('admin.common.required')}
            required
          >
            {(control) => (
              <TextInput {...control} defaultValue="" data-testid="design.input.title" />
            )}
          </Field>
          <Field
            label={t('admin.design.field_slug')}
            hint={t('admin.design.hint_slug')}
            error={
              /^[a-z0-9-]*$/.test(slug)
                ? undefined
                : t('admin.validation.invalid', { label: t('admin.design.field_slug') })
            }
          >
            {(control) => (
              <TextInput
                {...control}
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
              />
            )}
          </Field>
          <Field label={t('admin.design.field_category')}>
            {(control) => (
              <Select {...control} defaultValue={SAMPLE_CATEGORIES[0]}>
                {SAMPLE_CATEGORIES.map((category) => (
                  <option key={category}>{category}</option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={`${t('admin.design.field_title')} (${t('admin.design.states_disabled')})`}>
            {(control) => (
              <TextInput {...control} disabled defaultValue={t('admin.design.button_disabled')} />
            )}
          </Field>
          <Field
            label={t('admin.design.field_summary')}
            requirement={t('admin.common.optional')}
            counter={{ value: note, max: 120 }}
            className="md:col-span-2"
          >
            {(control) => (
              <TextArea
                {...control}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            )}
          </Field>
          <label className="flex min-h-6 items-center gap-2 text-body-sm font-semibold">
            <Checkbox defaultChecked />
            {t('admin.design.field_notify')}
          </label>
        </div>
      </Specimen>
    </GallerySection>
  );
};
