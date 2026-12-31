import { PlanListSchema, type PlanList } from '@1minitman/contracts';
import { api, parseResponse } from './api';

/**
 * `GET /v1/plans` (P-1341 part 2): the plans on sale and their list prices, by store. The pay step
 * reads it to know a plan is sold in this platform's store, and for how long a period, before it
 * looks for the store package (no product id comes from the API: the package is found by name).
 */
export const PLANS_KEY = ['plans'] as const;

type Client = { GET: (path: string) => Promise<{ data?: unknown }> };

export const createPlansCalls = (client: Client) => ({
  list: async (): Promise<PlanList> =>
    parseResponse(PlanListSchema, (await client.GET('/v1/plans')).data),
});

export const plansCalls = createPlansCalls(api as unknown as Client);
