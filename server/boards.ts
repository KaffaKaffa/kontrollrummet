import { execFile } from './proc.ts';
import { promisify } from 'node:util';
import { identityEnv, type Identity } from './accounts.ts';
import { azureRemote } from './git.ts';

const run = promisify(execFile);

/**
 * Azure DevOps Boards for a team whose repo lives in Azure DevOps: work items,
 * their comments and queries, through `az rest` as the team's az profile. The
 * organisation and project come from the repo's origin, like everything else
 * about the host.
 */

/** The Azure DevOps resource az asks a token for. */
const DEVOPS = '499b84ac-1321-427f-aa17-267ca6975798';

export interface BoardsTarget {
  repo: string;
  who: Identity;
}

export interface WorkItem {
  id: number;
  title: string;
  state: string;
  type: string;
  tags: string[];
  /** HTML, as Boards stores it. */
  description: string;
  createdBy: string;
  url: string;
}

export interface WorkItemComment {
  id: number;
  /** HTML, as Boards stores it. */
  text: string;
  by: string;
  at: string;
}

async function rest<T>(t: BoardsTarget, method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
  const { org, project } = await azureRemote(t.repo);
  const url = `https://dev.azure.com/${org}/${encodeURIComponent(project)}/_apis/${path}`;
  const args = ['rest', '--method', method, '--resource', DEVOPS, '--url', url, '-o', 'json'];
  if (body !== undefined) args.push('--headers', `Content-Type=${contentType}`, '--body', JSON.stringify(body));
  const { stdout } = await run('az', args, { cwd: t.repo, env: identityEnv(t.who), maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
  return (stdout.trim() ? JSON.parse(stdout) : null) as T;
}

type RawItem = { id: number; fields: Record<string, unknown> };

export async function webUrl(t: BoardsTarget, id: number) {
  const { org, project } = await azureRemote(t.repo);
  return `https://dev.azure.com/${org}/${encodeURIComponent(project)}/_workitems/edit/${id}`;
}

async function toItem(t: BoardsTarget, raw: RawItem): Promise<WorkItem> {
  const f = raw.fields;
  const tags = String(f['System.Tags'] ?? '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    id: raw.id,
    title: String(f['System.Title'] ?? ''),
    state: String(f['System.State'] ?? ''),
    type: String(f['System.WorkItemType'] ?? ''),
    tags,
    description: String(f['System.Description'] ?? ''),
    createdBy: (f['System.CreatedBy'] as { uniqueName?: string; displayName?: string } | undefined)?.uniqueName ?? '',
    url: await webUrl(t, raw.id),
  };
}

/** Text, as HTML Boards will keep: escaped, line breaks as <br>. */
export function textToHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');
}

/** Boards HTML back to plain text for an agent. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function createWorkItem(t: BoardsTarget, type: string, fields: Record<string, string>): Promise<WorkItem> {
  const ops = Object.entries(fields).map(([k, v]) => ({ op: 'add', path: `/fields/${k}`, value: v }));
  const raw = await rest<RawItem>(t, 'post', `wit/workitems/$${encodeURIComponent(type)}?api-version=7.1`, ops, 'application/json-patch+json');
  return toItem(t, raw);
}

export async function updateWorkItem(t: BoardsTarget, id: number, fields: Record<string, string>): Promise<void> {
  const ops = Object.entries(fields).map(([k, v]) => ({ op: 'add', path: `/fields/${k}`, value: v }));
  await rest(t, 'patch', `wit/workitems/${id}?api-version=7.1`, ops, 'application/json-patch+json');
}

export async function getWorkItem(t: BoardsTarget, id: number): Promise<WorkItem> {
  return toItem(t, await rest<RawItem>(t, 'get', `wit/workitems/${id}?api-version=7.1`));
}

/** Ids matching a WIQL query in the repo's project; `@project` works. */
export async function queryIds(t: BoardsTarget, wiql: string, top = 50): Promise<number[]> {
  const res = await rest<{ workItems: { id: number }[] }>(t, 'post', `wit/wiql?$top=${top}&api-version=7.1`, { query: wiql });
  return res.workItems.map((w) => w.id);
}

/** Work items by id, in that order (at most 200 at a time). */
export async function getWorkItems(t: BoardsTarget, ids: number[]): Promise<WorkItem[]> {
  if (!ids.length) return [];
  const res = await rest<{ value: RawItem[] }>(t, 'get', `wit/workitems?ids=${ids.slice(0, 200).join(',')}&api-version=7.1`);
  return Promise.all(res.value.map((r) => toItem(t, r)));
}

/** Raw fields of work items by id (at most 200), for the fields WorkItem does not carry. */
export async function getFields(t: BoardsTarget, ids: number[], fields: string[]): Promise<{ id: number; fields: Record<string, unknown> }[]> {
  if (!ids.length) return [];
  const res = await rest<{ value: RawItem[] }>(t, 'get', `wit/workitems?ids=${ids.slice(0, 200).join(',')}&fields=${fields.map(encodeURIComponent).join(',')}&api-version=7.1`);
  return res.value;
}

export async function addComment(t: BoardsTarget, id: number, html: string): Promise<void> {
  await rest(t, 'post', `wit/workItems/${id}/comments?api-version=7.1-preview.4`, { text: html });
}

/** Comments on a work item, oldest first. */
export async function listComments(t: BoardsTarget, id: number): Promise<WorkItemComment[]> {
  const res = await rest<{ comments: { id: number; text: string; createdBy: { uniqueName?: string; displayName?: string }; createdDate: string; isDeleted?: boolean }[] }>(
    t,
    'get',
    `wit/workItems/${id}/comments?order=asc&$top=200&api-version=7.1-preview.4`,
  );
  return res.comments
    .filter((c) => !c.isDeleted)
    .map((c) => ({ id: c.id, text: c.text ?? '', by: c.createdBy?.uniqueName ?? c.createdBy?.displayName ?? '', at: c.createdDate }));
}

/** WIQL strings are single-quoted; a quote inside is doubled. */
export const wiqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
