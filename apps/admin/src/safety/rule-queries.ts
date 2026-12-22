import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { ruleQuery, type RuleSearch } from '../lib/abuse-rules';
import { call } from '../lib/problem';

// A17's abuse rule reads (MOD-09-ADM-04, P-0792). The API has no read of one rule by id, so a
// rule's page finds it in the unfiltered list, 100 at a time (rules are few; the entry notes it).

/** The most pages read looking for one rule (10,000 rules), so a broken cursor cannot loop. */
const MAX_PAGES = 100;

export const ruleQuery1 = (id: string) =>
  queryOptions({
    queryKey: ['safety', 'rule', id],
    queryFn: async () => {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await call(
          api.GET('/admin/v1/abuse-rules', {
            params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } as never },
          }),
        );
        const found = result.items.find((rule) => rule.id === id);
        if (found) return found;
        if (!result.next_cursor) break;
        cursor = result.next_cursor;
      }
      return null;
    },
    retry: false,
  });

export const ruleListQuery = (search: RuleSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'rules', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/abuse-rules', { params: { query: ruleQuery(search, cursor) as never } }),
      ),
    retry: false,
  });

export const ruleHitsQuery = (id: string, days: number, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'rule-hits', id, days, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/abuse-rules/{id}/hits', {
          params: { path: { id }, query: { days, ...(cursor ? { cursor } : {}) } as never },
        }),
      ),
    retry: false,
  });
