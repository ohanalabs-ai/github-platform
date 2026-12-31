// Test helper (not loaded by any workflow): an in-memory issue-comments API with the calls card.ts / meta.ts /
// comment.ts / build-attestation/run.ts make. `onBeforeUpdate` lets a test interleave a second writer.
export interface FakeComment { id: number; body: string; user: { type: string } }

export function fakeGithub(initial: FakeComment[] = []) {
  const comments: FakeComment[] = initial.map((c) => ({ ...c }));
  let next = Math.max(100, ...comments.map((c) => c.id)) + 1;
  const ops: string[] = [];
  const hooks: { onBeforeUpdate?: (id: number) => Promise<void> | void; onAfterCreate?: (id: number) => Promise<void> | void } = {};
  const find = (id: number) => {
    const c = comments.find((x) => x.id === id);
    if (!c) throw Object.assign(new Error("Not Found"), { status: 404 });
    return c;
  };
  const github = {
    paginate: async (_fn: unknown, _p: unknown) => comments.map((c) => ({ ...c })),
    rest: {
      issues: {
        listComments: () => {},
        getComment: async (p: { comment_id: number }) => ({ data: { ...find(p.comment_id) } }),
        createComment: async (p: { body: string }) => {
          const c = { id: next++, body: p.body, user: { type: "Bot" } };
          comments.push(c); ops.push(`create ${c.id}`);
          await hooks.onAfterCreate?.(c.id);
          return { data: { ...c } };
        },
        updateComment: async (p: { comment_id: number; body: string }) => {
          await hooks.onBeforeUpdate?.(p.comment_id);
          find(p.comment_id).body = p.body; ops.push(`update ${p.comment_id}`);
          return { data: {} };
        },
        deleteComment: async (p: { comment_id: number }) => {
          const i = comments.findIndex((x) => x.id === p.comment_id);
          if (i >= 0) comments.splice(i, 1);
          ops.push(`delete ${p.comment_id}`);
          return { data: {} };
        },
      },
      repos: { listPullRequestsAssociatedWithCommit: async () => ({ data: [] }) },
    },
  };
  return { github, comments, ops, hooks };
}
