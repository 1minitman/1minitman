import {
  CodeBlock,
  EmptyState,
  KeyValueList,
  MaskedValue,
  MediaViewer,
  Timeline,
  VoiceNote,
  Button,
} from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { maskedValueLabels, mediaViewerLabels, voiceNoteLabels } from '../lib/labels';
import { SAMPLE_HASH, SAMPLE_HISTORY, SAMPLE_MEMBERS, SAMPLE_PHONE } from './fixtures';
import samplePhoto1 from './assets/sample-photo-1.svg';
import samplePhoto2 from './assets/sample-photo-2.svg';
import sampleVoice from './assets/sample-voice.wav';
import { GallerySection, Specimen } from './section';

// Imported, not served from public/, so they ship only with the gallery's own chunk.
const PHOTOS = [samplePhoto1, samplePhoto2].map((src, index, all) => ({
  id: String(index + 1),
  src,
  alt: t('admin.design.photo_alt', { current: index + 1, total: all.length }),
}));

export const MediaSection = () => {
  const [revealed, setRevealed] = useState(false);
  const member = SAMPLE_MEMBERS[0];
  const phone = maskedValueLabels(t('admin.design.phone_number'));

  return (
    <GallerySection id="media" screen="A-A01f-Media" title={t('admin.design.media_states')}>
      <div className="grid gap-6 lg:grid-cols-2">
        <Specimen title={t('admin.design.photos')}>
          <MediaViewer
            photos={PHOTOS}
            watermark={t('admin.design.watermark')}
            labels={mediaViewerLabels(t('admin.design.photos'))}
            className="max-w-sm"
          />
        </Specimen>
        <Specimen title={t('admin.design.voice')}>
          <VoiceNote
            src={sampleVoice}
            durationSeconds={3}
            transcript={t('admin.design.voice_transcript')}
            labels={voiceNoteLabels(t('admin.design.voice'))}
          />
        </Specimen>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Specimen title={t('admin.design.key_values')}>
          <KeyValueList
            copiedLabel={t('admin.common.copied')}
            items={[
              {
                id: 'id',
                label: t('admin.design.kv_short_id'),
                value: member?.id,
                code: true,
                copy: { value: member?.id ?? '', label: t('admin.design.copy_short_id') },
              },
              { id: 'city', label: t('admin.design.kv_city'), value: member?.city },
              { id: 'joined', label: t('admin.design.kv_joined'), value: member?.joined },
            ]}
          />
        </Specimen>
        <Specimen title={t('admin.design.masked_values')}>
          <div className="flex flex-col gap-3">
            <MaskedValue
              masked={SAMPLE_PHONE.masked}
              revealed={revealed ? SAMPLE_PHONE.revealed : undefined}
              canReveal
              onReveal={() => setRevealed(true)}
              labels={phone}
            />
            <MaskedValue masked={SAMPLE_PHONE.masked} canReveal={false} labels={phone} />
          </div>
        </Specimen>
        <Specimen title={t('admin.design.timeline')}>
          <Timeline label={t('admin.design.timeline')} events={SAMPLE_HISTORY} />
        </Specimen>
        <Specimen title={t('admin.design.code_label')}>
          <CodeBlock
            code={SAMPLE_HASH}
            label={t('admin.design.code_label')}
            copyLabel={t('admin.design.copy_hash')}
            copiedLabel={t('admin.common.copied')}
          />
        </Specimen>
      </div>

      <EmptyState
        title={t('admin.design.empty_title')}
        body={t('admin.design.empty_body')}
        headingLevel={3}
        actions={<Button variant="secondary">{t('admin.common.save_view')}</Button>}
      />
    </GallerySection>
  );
};
