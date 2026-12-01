import { execFileSync } from './proc.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expandHome, TEAMS_DIR } from './config.ts';

/**
 * Who runs this control room: the person agents ask, notify and wait for.
 * Resolved once at start, in this order:
 *   1. CONTROL_ROOM_OWNER
 *   2. `owner`, else `handoff.name`, in a team's team.local.json (never team.json,
 *      which is shared and would name someone else)
 *   3. for a team whose repo lives in Azure DevOps: the first name of the account
 *      az is signed in to there (connectionData), else its e-mail
 *   4. the first name on the signed-in GitHub account (gh api user), else its login
 */

type Local = { owner?: string; handoff?: { name?: string }; repo?: string; azureConfigDir?: string };

function localConfigs(): Local[] {
  if (!existsSync(TEAMS_DIR)) return [];
  const out: Local[] = [];
  for (const dir of readdirSync(TEAMS_DIR).sort()) {
    const path = join(TEAMS_DIR, dir, 'team.local.json');
    if (!existsSync(path)) continue;
    try {
      out.push(JSON.parse(readFileSync(path, 'utf8')) as Local);
    } catch {
      // A broken local file is reported where the team is loaded; here it just has no name.
    }
  }
  return out;
}

function fromLocalConfig(): string | undefined {
  for (const local of localConfigs()) {
    const name = (local.owner ?? local.handoff?.name ?? '').trim();
    if (name) return name;
  }
  return undefined;
}

/** The organisation of a checkout whose origin is in Azure DevOps. */
function devopsOrg(repo: string): string | undefined {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /dev\.azure\.com[/:](?:v3\/)?([^/]+)\//.exec(remote) ?? /([\w-]+)\.visualstudio\.com\//.exec(remote);
    return m?.[1].replace(/^[^@]+@/, '');
  } catch {
    return undefined;
  }
}

function fromAzureDevOps(): string | undefined {
  for (const local of localConfigs()) {
    if (!local.repo) continue;
    const org = devopsOrg(expandHome(local.repo));
    if (!org) continue;
    try {
      const env = { ...process.env };
      if (local.azureConfigDir) env.AZURE_CONFIG_DIR = expandHome(local.azureConfigDir);
      const out = execFileSync(
        'az',
        ['rest', '--method', 'get', '--resource', '499b84ac-1321-427f-aa17-267ca6975798', '--url', `https://dev.azure.com/${org}/_apis/connectionData?api-version=7.1-preview`, '--query', '[authenticatedUser.providerDisplayName, authenticatedUser.properties.Account."$value"]', '-o', 'tsv'],
        { encoding: 'utf8', env, timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const [name = '', account = ''] = out.trim().split(/\s*\n\s*|\t/);
      const first = name.trim().split(/\s+/)[0] || account.trim();
      if (first) return first;
    } catch {
      // Not signed in to that organisation: the next team, or GitHub.
    }
  }
  return undefined;
}

function fromGitHub(): string | undefined {
  try {
    const out = execFileSync('gh', ['api', 'user', '--jq', '[.name // "", .login] | @tsv'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [name = '', login = ''] = out.trim().split('\t');
    return name.trim().split(/\s+/)[0] || login.trim() || undefined;
  } catch {
    return undefined;
  }
}

export const OWNER: string = process.env.CONTROL_ROOM_OWNER?.trim() || fromLocalConfig() || fromAzureDevOps() || fromGitHub() || 'ägaren';

/** Swedish genitive: Annas, but the owner, Max and Inez stay as they are. */
export const OWNERS: string = /[sxz]$/i.test(OWNER) ? OWNER : `${OWNER}s`;

/** Prompts in shared.md and roles/*.md write {{owner}} and {{owners}} for the name. */
export const withOwner = (text: string) => text.replaceAll('{{owners}}', OWNERS).replaceAll('{{owner}}', OWNER);
