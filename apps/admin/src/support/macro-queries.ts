import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { MacroSearch } from '../lib/macros';
import { call } from '../lib/problem';

// A27's macro list (MOD-14-ADM, P-0742): the support macros by name, all of them or by state. The
// list is short (one domain's saved replies) and comes whole, with no paging.

export const macrosQuery = (active: MacroSearch['active']) =>
  queryOptions({
    queryKey: ['support', 'macros', active ?? 'all'],
    queryFn: () =>
      call(
        api.GET('/admin/v1/support/macros', {
          params: { query: active === undefined ? {} : { active: active ? 'true' : 'false' } },
        }),
      ),
    retry: false,
  });
