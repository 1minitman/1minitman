import { problem, type FakeConsole } from './console-api';

// A09's saved views (P-0693) on the fake API: a small store, versioned as the API's (P-0701).

export const SHARED_VIEW_ID = '0191a2b3-c4d5-7e6f-8a9b-dddddddddd01';

interface View {
  id: string;
  module: string;
  name: string;
  query: string;
  columns: string[];
  shared_role_id: string | null;
  shared: boolean;
  /** P-0723: on an own shared view, whether the owner still holds the role; else null. */
  share_active: boolean | null;
  created_at: string;
  updated_at: string;
  version: string;
}

export const answerSavedViews = (console: FakeConsole, initial: Partial<View>[] = []) => {
  let made = 0;
  let clock = 1_000_000;
  const stamp = () => String((clock += 1));
  const now = new Date().toISOString();
  const views: View[] = initial.map((view, index) => ({
    id: view.id ?? `0191a2b3-c4d5-7e6f-8a9b-eeeeeeeeee${String(index).padStart(2, '0')}`,
    module: 'A09',
    name: view.name ?? `View ${index}`,
    query: view.query ?? '',
    columns: [],
    shared_role_id: view.shared_role_id ?? null,
    shared: view.shared ?? false,
    share_active:
      view.share_active !== undefined
        ? view.share_active
        : !view.shared && view.shared_role_id
          ? true
          : null,
    created_at: now,
    updated_at: now,
    version: stamp(),
  }));
  const find = (path: string) => views.find((view) => path.endsWith(view.id));
  const headers = (view: View) => ({ etag: `"${view.version}"` });

  console.answer('GET /admin/v1/saved-views', (_body, _state, _path, query) => ({
    status: 200,
    json: { items: views.filter((view) => view.module === query.get('module')) },
  }));
  console.answer('POST /admin/v1/saved-views', (body) => {
    const input = body as {
      module: string;
      name: string;
      query: string;
      shared_role_id: string | null;
    };
    if (views.some((view) => !view.shared && view.name === input.name)) {
      return problem(409, 'conflict', { detail: 'A view of that name exists.' });
    }
    made += 1;
    const view: View = {
      id: `0191a2b3-c4d5-7e6f-8a9b-ffffffffff${String(made).padStart(2, '0')}`,
      module: input.module,
      name: input.name,
      query: input.query,
      columns: [],
      shared_role_id: input.shared_role_id ?? null,
      shared: false,
      share_active: input.shared_role_id ? true : null,
      created_at: now,
      updated_at: now,
      version: stamp(),
    };
    views.push(view);
    return { status: 201, json: view, headers: headers(view) };
  });
  console.answer('PATCH /admin/v1/saved-views/{view_id}', (body, state, path) => {
    const view = find(path);
    if (!view || view.shared) return problem(404, 'not_found');
    if (state.calls.at(-1)?.ifMatch !== `"${view.version}"`) {
      return problem(412, 'precondition_failed');
    }
    Object.assign(view, body as object, { version: stamp() });
    // Stopping the share clears it; a rename keeps it as it was (paused or live).
    if (view.shared_role_id === null) view.share_active = null;
    return { status: 200, json: view, headers: headers(view) };
  });
  console.answer('DELETE /admin/v1/saved-views/{view_id}', (_body, state, path) => {
    const view = find(path);
    if (!view || view.shared) return problem(404, 'not_found');
    if (state.calls.at(-1)?.ifMatch !== `"${view.version}"`) {
      return problem(412, 'precondition_failed');
    }
    views.splice(views.indexOf(view), 1);
    return { status: 204 };
  });
  return views;
};
