import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Button } from './button';
import { Field, countCharacters } from './field';
import { Form, FormField, useZodForm } from './form';
import { TextArea, TextInput } from './input';

describe('countCharacters', () => {
  it('counts code points, so an emoji counts once', () => {
    expect(countCharacters('abc')).toBe(3);
    expect(countCharacters('a😀b')).toBe(3);
    expect(countCharacters('')).toBe(0);
  });
});

describe('Field', () => {
  it('ties the control to its hint, counter and error, and marks it invalid', () => {
    render(
      <Field
        label="Slug"
        requirement="Required"
        required
        hint="Lower case."
        error="Choose another slug."
        counter={{ value: 'intro', max: 80 }}
      >
        {(control) => <TextInput {...control} defaultValue="intro" />}
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: 'Slug' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-required', 'true');
    expect(input).toHaveAccessibleDescription('Choose another slug. Lower case. 5 / 80');
    expect(screen.getByText('Required')).toBeVisible();
  });

  it('shows the counter always for short limits, and from 80 % for long ones', () => {
    const long = (value: string) => (
      <Field label="Body" counter={{ value, max: 1000 }}>
        {(control) => <TextArea {...control} defaultValue={value} />}
      </Field>
    );
    const { rerender } = render(long('x'.repeat(799)));
    expect(screen.queryByText('799 / 1000')).toBeNull();
    rerender(long('x'.repeat(800)));
    expect(screen.getByText('800 / 1000')).toBeVisible();
  });

  it('announces the counter only once the limit is passed', () => {
    const view = (value: string) => (
      <Field label="Title" counter={{ value, max: 5 }}>
        {(control) => <TextInput {...control} defaultValue={value} />}
      </Field>
    );
    const { rerender } = render(view('12345'));
    expect(screen.getByText('5 / 5')).toHaveAttribute('aria-live', 'off');
    rerender(view('123456'));
    expect(screen.getByText('6 / 5')).toHaveAttribute('aria-live', 'polite');
  });
});

const schema = z.object({
  title: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  summary: z.string().max(300),
  category: z.string().min(1),
});

const Article = ({
  onSubmit,
  fields = ['title', 'slug', 'summary', 'category'] as const,
}: {
  onSubmit: (values: z.output<typeof schema>) => void;
  fields?: readonly (keyof z.output<typeof schema>)[];
}) => {
  const form = useZodForm(schema, { title: '', slug: '', summary: '', category: 'Safety' });
  const labels = { title: 'Title', slug: 'Slug', summary: 'Summary', category: 'Category' };
  return (
    <Form
      form={form}
      onSubmit={onSubmit}
      idPrefix="article"
      resolveMessage={(error, label) => `Check ${label} (${error.type})`}
      labels={{ summaryTitle: (count) => `${count} fields need fixing` }}
      fieldLabels={Object.fromEntries(fields.map((name) => [name, labels[name]]))}
    >
      {fields.map((name) => (
        <FormField<z.input<typeof schema>>
          key={name}
          name={name}
          label={labels[name]}
          maxLength={name === 'summary' ? 300 : undefined}
        >
          {(control) => <TextInput {...control} />}
        </FormField>
      ))}
      <Button type="submit">Save draft</Button>
    </Form>
  );
};

describe('Form', () => {
  it('shows nothing while first typing, validates on blur, and clears as soon as the value is valid', async () => {
    const user = userEvent.setup();
    render(<Article onSubmit={vi.fn()} />);
    const slug = screen.getByRole('textbox', { name: 'Slug' });

    await user.type(slug, 'Not Valid');
    expect(slug).not.toHaveAttribute('aria-invalid');

    await user.tab();
    expect(slug).toHaveAttribute('aria-invalid', 'true');
    expect(slug).toHaveAccessibleDescription(expect.stringContaining('Check Slug'));

    await user.clear(slug);
    await user.type(slug, 'one-minute-intro');
    expect(slug).not.toHaveAttribute('aria-invalid');
  });

  it('on a failed submit sends nothing, focuses the first invalid field and lists every failure', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Article onSubmit={onSubmit} />);

    await user.click(screen.getByRole('button', { name: 'Save draft' }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus();
    const summary = screen.getByRole('group', { name: '2 fields need fixing' });
    const links = within(summary).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '#article-title',
      '#article-slug',
    ]);
    expect(document.getElementById('article-title')).toBe(
      screen.getByRole('textbox', { name: 'Title' }),
    );
  });

  it('submits the parsed values once every field is valid', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Article onSubmit={onSubmit} />);
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'How the intro works');
    await user.type(screen.getByRole('textbox', { name: 'Slug' }), 'one-minute-intro');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(onSubmit).toHaveBeenCalledWith(
      { title: 'How the intro works', slug: 'one-minute-intro', summary: '', category: 'Safety' },
      expect.anything(),
    );
  });

  it('does not accept pasted text silently cut short: it takes it and reports the limit', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Article onSubmit={onSubmit} />);
    const summary = screen.getByRole('textbox', { name: 'Summary' });
    await user.click(summary);
    await user.paste('x'.repeat(301));
    expect(summary).toHaveValue('x'.repeat(301));
    expect(screen.getByText('301 / 300')).toBeVisible();
    await user.tab();
    expect(summary).toHaveAttribute('aria-invalid', 'true');
  });

  it('a short form shows its messages under the fields without a summary', async () => {
    const user = userEvent.setup();
    render(<Article onSubmit={vi.fn()} fields={['title', 'slug']} />);
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveAttribute('aria-invalid', 'true');
  });
});
