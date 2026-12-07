import {
  Button,
  Form,
  FormField,
  Select,
  TextArea,
  TextInput,
  useToast,
  useZodForm,
} from '@1minitman/ui-web';
import { z } from 'zod';
import { t } from '../lib/i18n';
import { validationMessage } from '../lib/labels';
import { SAMPLE_CATEGORIES } from './fixtures';
import { GallerySection, Specimen } from './section';

// Sample limits. A real form takes its limits from the API's schema, never from the screen.
const SUMMARY_MAX = 300;
const ArticleSchema = z.object({
  title: z.string().trim().min(1).max(80),
  slug: z
    .string()
    .trim()
    .min(1)
    .regex(/^[a-z0-9-]+$/),
  category: z.string().min(1),
  summary: z.string().max(SUMMARY_MAX),
  body: z.string().trim().min(1),
});
type ArticleInput = z.input<typeof ArticleSchema>;

export const FormsSection = () => {
  const toast = useToast();
  const form = useZodForm(ArticleSchema, {
    title: '',
    slug: '',
    category: SAMPLE_CATEGORIES[0] ?? '',
    summary: '',
    body: '',
  });
  const required = t('admin.common.required');

  return (
    <GallerySection id="forms" screen="A-A01c-Forms" title={t('admin.design.drawer_forms')}>
      <Specimen title={t('admin.design.form_title')}>
        <Form
          form={form}
          idPrefix="design-article"
          className="grid max-w-2xl gap-4"
          resolveMessage={validationMessage}
          labels={{ summaryTitle: (count) => t('admin.common.fields_need_fixing', { count }) }}
          fieldLabels={{
            title: t('admin.design.field_title'),
            slug: t('admin.design.field_slug'),
            category: t('admin.design.field_category'),
            summary: t('admin.design.field_summary'),
            body: t('admin.design.field_body'),
          }}
          onSubmit={() => {
            toast.show({ message: t('admin.design.form_saved') });
            form.reset();
          }}
        >
          <FormField<ArticleInput>
            name="title"
            label={t('admin.design.field_title')}
            requirement={required}
            required
            maxLength={80}
          >
            {(control) => <TextInput {...control} />}
          </FormField>
          <FormField<ArticleInput>
            name="slug"
            label={t('admin.design.field_slug')}
            requirement={required}
            required
            hint={t('admin.design.hint_slug')}
          >
            {(control) => <TextInput {...control} autoCapitalize="none" spellCheck={false} />}
          </FormField>
          <FormField<ArticleInput> name="category" label={t('admin.design.field_category')}>
            {(control) => (
              <Select {...control}>
                {SAMPLE_CATEGORIES.map((category) => (
                  <option key={category}>{category}</option>
                ))}
              </Select>
            )}
          </FormField>
          <FormField<ArticleInput>
            name="summary"
            label={t('admin.design.field_summary')}
            requirement={t('admin.common.optional')}
            maxLength={SUMMARY_MAX}
          >
            {(control) => <TextArea {...control} rows={3} />}
          </FormField>
          <FormField<ArticleInput>
            name="body"
            label={t('admin.design.field_body')}
            requirement={required}
            required
          >
            {(control) => <TextArea {...control} rows={5} />}
          </FormField>
          <div>
            <Button type="submit" data-testid="design.form.submit">
              {t('admin.design.button_primary')}
            </Button>
          </div>
        </Form>
      </Specimen>
    </GallerySection>
  );
};
