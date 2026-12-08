import { Button, ConfirmDialog, useToast } from '@1minitman/ui-web';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';

// Admin spec A03, board A02d "Sign out other sessions": every live session of the signed-in
// admin but this one ends in one action (`POST /me/sessions/revoke-others`, TRX-113). Like
// ending one own session, it takes no reason and no fresh check.

export const SignOutOthers = () => {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const key = useActionKey();

  const signOut = useMutation({
    mutationFn: () =>
      key.run(null, (header) =>
        call(api.POST('/admin/v1/me/sessions/revoke-others', { params: { header } })),
      ),
    onSuccess: ({ revoked }) => {
      setAsking(false);
      toast.show({
        message:
          revoked > 0
            ? t('admin.sessions.signed_out_others', { count: revoked })
            : t('admin.sessions.signed_out_none'),
      });
    },
    onError: (error) => {
      setAsking(false);
      toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['me', 'sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-sessions'] });
    },
  });

  return (
    <>
      <Button
        variant="secondary"
        data-testid="sessions.sign-out-others"
        onClick={() => setAsking(true)}
      >
        {t('admin.sessions.sign_out_others')}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => {
          if (!open && !signOut.isPending) setAsking(false);
        }}
        title={t('admin.sessions.sign_out_others_title')}
        description={t('admin.sessions.sign_out_others_body')}
        destructive
        labels={{
          confirm: t('admin.sessions.sign_out_others'),
          cancel: t('admin.common.cancel'),
        }}
        busy={signOut.isPending}
        onConfirm={() => signOut.mutate()}
      />
    </>
  );
};
