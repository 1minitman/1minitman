import { zodResolver } from '@hookform/resolvers/zod';
import { CircleAlert } from 'lucide-react';
import { createContext, useContext, type ReactNode } from 'react';
import {
  FormProvider,
  useController,
  useForm,
  useFormContext,
  type DefaultValues,
  type FieldError,
  type FieldPath,
  type FieldValues,
  type Resolver,
  type UseFormReturn,
} from 'react-hook-form';
import type { z } from 'zod';
import { cn } from '../lib/cn';
import { Field, type FieldControlProps } from './field';

/** Forms with more fields than this show an error summary on a failed submit (1MM-STD-21 section 7). */
const SUMMARY_ABOVE_FIELDS = 3;

/**
 * react-hook-form with a zod schema shared with the API (`packages/contracts`), validating
 * as 1MM-STD-21 section 7 sets out: nothing while first typing, the field on blur, every
 * change after an error, and everything on submit.
 */
export const useZodForm = <TSchema extends z.ZodType<FieldValues, FieldValues>>(
  schema: TSchema,
  defaultValues: DefaultValues<z.input<TSchema>>,
): UseFormReturn<z.input<TSchema>, unknown, z.output<TSchema>> =>
  useForm<z.input<TSchema>, unknown, z.output<TSchema>>({
    // The resolver's own overloads cannot follow a generic schema; its runtime contract is
    // exactly this input and output pair.
    resolver: zodResolver(schema) as unknown as Resolver<
      z.input<TSchema>,
      unknown,
      z.output<TSchema>
    >,
    defaultValues,
    mode: 'onTouched',
    reValidateMode: 'onChange',
    shouldFocusError: true,
  });

type MessageResolver = (error: FieldError, label: string) => string;

interface FormLabels {
  /** Heading of the error summary. Receives the number of fields in error. */
  summaryTitle: (count: number) => string;
}

const FormSettings = createContext<{ resolveMessage: MessageResolver; idPrefix: string }>({
  resolveMessage: (error) => error.message ?? '',
  idPrefix: 'field',
});

export interface FormProps<TInput extends FieldValues, TOutput extends FieldValues> {
  form: UseFormReturn<TInput, unknown, TOutput>;
  /** Called with the parsed values once every field is valid. */
  onSubmit: (values: TOutput) => void | Promise<void>;
  /**
   * Turns a field failure into the catalogue message (`error.field.<code>` with the label and
   * the limits filled in). Schema messages are for developers and are never shown as they are.
   */
  resolveMessage: MessageResolver;
  labels: FormLabels;
  /** Field name → label, in display order: used by the error summary. */
  fieldLabels: Partial<Record<FieldPath<TInput>, string>>;
  /** Prefix for field ids, unique on the page, so the summary can link to each field. */
  idPrefix: string;
  /** A form-level message: a server answer that belongs to no field on screen. */
  formError?: ReactNode;
  'aria-labelledby'?: string;
  className?: string;
  children: ReactNode;
}

export const fieldId = (idPrefix: string, name: string) =>
  `${idPrefix}-${name.replace(/\./g, '-')}`;

/**
 * The form element. `noValidate` because the messages are ours, not the browser's. On a
 * failed submit nothing is sent, every failing field shows its message, focus goes to the
 * first invalid field, and longer forms get a summary that links to each one.
 */
export const Form = <TInput extends FieldValues, TOutput extends FieldValues>({
  form,
  onSubmit,
  resolveMessage,
  labels,
  fieldLabels,
  idPrefix,
  formError,
  className,
  children,
  ...rest
}: FormProps<TInput, TOutput>) => {
  const { errors, submitCount } = form.formState;
  const names = Object.keys(fieldLabels) as FieldPath<TInput>[];
  const failing = names.filter((name) => form.getFieldState(name, form.formState).error);
  // Reading `errors` subscribes this component to validation changes.
  const showSummary =
    submitCount > 0 &&
    Object.keys(errors).length > 0 &&
    names.length > SUMMARY_ABOVE_FIELDS &&
    failing.length > 0;

  return (
    <FormSettings.Provider value={{ resolveMessage, idPrefix }}>
      <FormProvider {...form}>
        <form
          noValidate
          className={cn('flex flex-col gap-4', className)}
          onSubmit={(event) => {
            void form.handleSubmit(onSubmit)(event);
          }}
          {...rest}
        >
          {showSummary ? (
            <div
              role="group"
              aria-labelledby={`${idPrefix}-summary`}
              tabIndex={-1}
              className="rounded-sm border-2 border-error p-3 text-body-sm"
            >
              <h3 id={`${idPrefix}-summary`} className="flex items-center gap-2 font-bold">
                <CircleAlert aria-hidden focusable={false} className="size-4 text-error" />
                {labels.summaryTitle(failing.length)}
              </h3>
              <ul className="mt-2 list-disc pl-6">
                {failing.map((name) => {
                  const error = form.getFieldState(name, form.formState).error;
                  const label = fieldLabels[name] ?? name;
                  return (
                    <li key={name}>
                      <a
                        href={`#${fieldId(idPrefix, name)}`}
                        className="underline underline-offset-2"
                      >
                        {error ? resolveMessage(error, label) : label}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          {formError ? (
            <p role="alert" className="flex items-start gap-2 text-body-sm font-bold">
              <CircleAlert
                aria-hidden
                focusable={false}
                className="mt-0.5 size-4 shrink-0 text-error"
              />
              {formError}
            </p>
          ) : null}
          {children}
        </form>
      </FormProvider>
    </FormSettings.Provider>
  );
};

export interface FormFieldRenderProps extends FieldControlProps {
  name: string;
  value: string;
  onChange: (event: { target: { value: string } } | string) => void;
  onBlur: () => void;
  ref: (element: HTMLElement | null) => void;
  disabled: boolean | undefined;
}

export interface FormFieldProps<TInput extends FieldValues> {
  name: FieldPath<TInput>;
  label: string;
  requirement?: string;
  required?: boolean;
  hint?: ReactNode;
  /** Character limit shown as a counter. The limit comes from the same config value the schema used. */
  maxLength?: number;
  className?: string;
  /** Renders the control: spread the props onto a TextInput, TextArea or Select. */
  children: (control: FormFieldRenderProps) => ReactNode;
}

/** One field of a `Form`: connects the control to react-hook-form and to its label and messages. */
export const FormField = <TInput extends FieldValues>({
  name,
  label,
  requirement,
  required,
  hint,
  maxLength,
  className,
  children,
}: FormFieldProps<TInput>) => {
  const { control } = useFormContext<TInput>();
  const { resolveMessage, idPrefix } = useContext(FormSettings);
  const { field, fieldState } = useController({ name, control });
  const value = typeof field.value === 'string' ? field.value : '';

  return (
    <Field
      id={fieldId(idPrefix, name)}
      label={label}
      requirement={requirement}
      required={required}
      hint={hint}
      error={fieldState.error ? resolveMessage(fieldState.error, label) : undefined}
      counter={maxLength === undefined ? undefined : { value, max: maxLength }}
      className={className}
    >
      {(controlProps) =>
        children({
          ...controlProps,
          name: field.name,
          value,
          onChange: field.onChange as FormFieldRenderProps['onChange'],
          onBlur: field.onBlur,
          ref: field.ref,
          disabled: field.disabled,
        })
      }
    </Field>
  );
};
