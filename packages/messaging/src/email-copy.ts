// Which copy an e-mail is rendered from (MOD-11-WRK-followup-email-copy, P-0285). A template may
// carry its own e-mail subject and body, `<code>.email.subject` and `<code>.email.body` (code in
// lower case, `n11.email.subject`), longer than the push it shares a title and body with. Delivery
// (`notifications.deliver`) and the A25 preview and test send call this one function, so a
// preview cannot drift from what is sent.

/** The keys of a template's own e-mail copy. */
export const emailCopyKeys = (code: string) => {
  const prefix = code.toLowerCase();
  return { subject: `${prefix}.email.subject`, body: `${prefix}.email.body` } as const;
};

export interface EmailCopyChoice {
  /** The key the subject is rendered from. */
  subjectKey: string;
  /** The key the text is rendered from. */
  bodyKey: string;
  /** `email` when the template's e-mail pair is used, `title_body` when it falls back. */
  source: 'email' | 'title_body';
}

/**
 * The template's e-mail pair when both keys are present, else its title and body. Both or neither:
 * an e-mail subject is never sent over the push body, nor the reverse. `present` answers for one
 * key whether published copy exists in the recipient's locale or in English (rule 14).
 */
export const chooseEmailCopy = (
  template: { code: string; titleKey: string; bodyKey: string },
  present: (key: string) => boolean,
): EmailCopyChoice => {
  const email = emailCopyKeys(template.code);
  return present(email.subject) && present(email.body)
    ? { subjectKey: email.subject, bodyKey: email.body, source: 'email' }
    : { subjectKey: template.titleKey, bodyKey: template.bodyKey, source: 'title_body' };
};
