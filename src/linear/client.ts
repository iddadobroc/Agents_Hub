/** Minimal Linear GraphQL client (personal API key). */
export class LinearClient {
  constructor(private apiKey: string, private endpoint = "https://api.linear.app/graphql") {}

  async gql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: this.apiKey },
      body: JSON.stringify({ query, variables }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || body.errors?.length) {
      const msg = body.errors?.map((e: any) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Linear API error: ${msg}`);
    }
    return body.data as T;
  }

  /** Issues (with comments) in the given teams updated after `since`. */
  async *updatedIssues(teamKeys: string[], since: Date) {
    let after: string | null = null;
    for (let page = 0; page < 400; page++) {
      const data: any = await this.gql(
        `query Updated($teams: [String!], $since: DateTimeOrDuration!, $after: String) {
          issues(first: 50, after: $after, orderBy: updatedAt,
                 filter: { team: { key: { in: $teams } }, updatedAt: { gt: $since } }) {
            nodes {
              id identifier title url updatedAt description
              state { name type } team { key } assignee { name email } parent { identifier }
              labels { nodes { name } }
              comments(first: 100, filter: { updatedAt: { gt: $since } }) {
                nodes { id body createdAt updatedAt user { name displayName email } botActor { name } }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { teams: teamKeys, since: since.toISOString(), after },
      );
      for (const n of data.issues.nodes) yield normaliseIssue(n);
      if (!data.issues.pageInfo.hasNextPage) return;
      after = data.issues.pageInfo.endCursor;
    }
  }

  async issue(idOrIdentifier: string) {
    const data: any = await this.gql(
      `query One($id: String!) { issue(id: $id) {
          id identifier title url updatedAt description
          state { name type } team { key } assignee { name email } parent { identifier } labels { nodes { name } }
        } }`,
      { id: idOrIdentifier },
    );
    return data.issue ? normaliseIssue({ ...data.issue, comments: { nodes: [] } }) : null;
  }

  /** A few issues by identifier (e.g. the chat channel tickets) with their comments updated after `since`. */
  async issuesWithComments(identifiers: string[], since: Date) {
    const out = [];
    for (const id of identifiers) {
      const data: any = await this.gql(
        `query One($id: String!, $since: DateTimeOrDuration!) { issue(id: $id) {
            id identifier title url updatedAt description
            state { name type } team { key } assignee { name email } parent { identifier } labels { nodes { name } }
            comments(first: 50, filter: { updatedAt: { gt: $since } }) {
              nodes { id body createdAt updatedAt user { name displayName email } botActor { name } }
            }
          } }`,
        { id, since: since.toISOString() },
      );
      if (data.issue) out.push(normaliseIssue(data.issue));
    }
    return out;
  }

  /** Bot labels (grok-*, claude-*, cursor-*, gemini-*, gpt-*) with their descriptions, e.g. "Founders Bot 1 (owner: Alex Doe)". */
  async botLabels(): Promise<{ name: string; description: string | null }[]> {
    const data: any = await this.gql(
      `query { issueLabels(first: 250, filter: { or: [{ name: { startsWith: "grok-" } }, { name: { startsWith: "claude-" } }, { name: { startsWith: "cursor-" } }, { name: { startsWith: "gemini-" } }, { name: { startsWith: "gpt-" } }] }) {
          nodes { name description } } }`,
    );
    return data.issueLabels.nodes;
  }

  /** Issue with label ids, for routing it to a bot (src/chat/assign.ts). */
  async issueForRouting(id: string) {
    const data: any = await this.gql(
      `query R($id: String!) { issue(id: $id) { id identifier team { key } state { name type } assignee { email } labels { nodes { id name } } } }`,
      { id },
    );
    const i = data.issue;
    if (!i) return null;
    return {
      id: i.id, identifier: i.identifier, team: i.team?.key ?? null, status: i.state?.name ?? null, statusType: i.state?.type ?? null,
      assigneeEmail: i.assignee?.email?.toLowerCase() ?? null, labels: (i.labels?.nodes ?? []) as { id: string; name: string }[],
    };
  }

  /** Label id by name: a workspace label or one of the issue's team (a team label can't go on another team's issue). */
  async labelId(name: string, team: string | null): Promise<string | null> {
    const data: any = await this.gql(
      `query L($n: String!) { issueLabels(first: 20, filter: { name: { eqIgnoreCase: $n } }) { nodes { id team { key } } } }`,
      { n: name },
    );
    const nodes: { id: string; team: { key: string } | null }[] = data.issueLabels.nodes;
    return (nodes.find((l) => l.team?.key === team) ?? nodes.find((l) => !l.team))?.id ?? null;
  }

  async userId(email: string): Promise<string | null> {
    const data: any = await this.gql(`query U($e: String!) { users(filter: { email: { eqIgnoreCase: $e } }) { nodes { id } } }`, { e: email });
    return data.users.nodes[0]?.id ?? null;
  }

  async updateIssue(id: string, input: { assigneeId?: string; addedLabelIds?: string[]; removedLabelIds?: string[] }) {
    const data: any = await this.gql(`mutation U($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`, { id, input });
    if (!data.issueUpdate?.success) throw new Error("Linear issueUpdate failed");
  }

  async createComment(identifier: string, body: string, parentId?: string): Promise<string | null> {
    const issue = await this.issue(identifier);
    if (!issue) throw new Error(`Linear issue ${identifier} not found`);
    const data: any = await this.gql(
      `mutation C($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }`,
      { input: { issueId: issue.linear_id, body, ...(parentId ? { parentId } : {}) } },
    );
    return data.commentCreate?.comment?.id ?? null;
  }
}

export interface LinearIssue {
  linear_id: string;
  identifier: string;
  title: string;
  url: string;
  updated_at: string;
  description: string | null;
  status: string | null;
  status_type: string | null;
  team: string | null;
  assignee: string | null;
  assignee_email: string | null;
  parent: string | null;
  labels: string[];
  comments: { id: string; body: string; created_at: string; updated_at?: string; author: string | null; author_email: string | null }[];
}

export function normaliseIssue(n: any): LinearIssue {
  return {
    linear_id: n.id,
    identifier: n.identifier,
    title: n.title,
    url: n.url,
    updated_at: n.updatedAt,
    description: n.description ? String(n.description).slice(0, 6000) : null,
    status: n.state?.name ?? null,
    status_type: n.state?.type ?? null,
    team: n.team?.key ?? null,
    assignee: n.assignee?.name ?? null,
    assignee_email: n.assignee?.email?.toLowerCase() ?? null,
    parent: n.parent?.identifier ?? null,
    labels: (n.labels?.nodes ?? []).map((l: any) => l.name),
    comments: (n.comments?.nodes ?? []).map((c: any) => ({
      id: c.id, body: c.body ?? "", created_at: c.createdAt, updated_at: c.updatedAt,
      author: c.botActor?.name ?? c.user?.displayName ?? c.user?.name ?? null,
      author_email: c.user?.email?.toLowerCase() ?? null,
    })),
  };
}
