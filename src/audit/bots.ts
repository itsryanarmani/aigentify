import type { AuditStatus, BotReachabilityResult, Endpoint, Snapshot } from './types.js';
import { isWafChallenge } from './signals.js';

export const LIVE_AI_BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'PerplexityBot', 'meta-webindexer'] as const;

interface RobotsGroup { agents: string[]; rules: Array<{ allow: boolean; path: string }> }

function parseGroups(robotsTxt: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let group: RobotsGroup | undefined;
  let sealed = true;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const match = /^([A-Za-z-]+)\s*:\s*(.*?)\s*$/.exec(rawLine.replace(/#.*$/, ''));
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2];
    if (field === 'user-agent') {
      if (!group || sealed) { group = { agents: [], rules: [] }; groups.push(group); sealed = false; }
      group.agents.push(value.split(/\s/)[0].toLowerCase());
      continue;
    }
    if (!group) continue;
    sealed = true;
    if ((field === 'allow' || field === 'disallow') && value) group.rules.push({ allow: field === 'allow', path: value });
  }
  return groups;
}

function ruleMatches(rulePath: string, targetPath: string): boolean {
  const anchored = rulePath.endsWith('$');
  const pattern = (anchored ? rulePath.slice(0, -1) : rulePath).replace(/[.+?^{}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(targetPath);
}

export function disallowedAgents(robotsTxt: string, agents: readonly string[], path = '/'): string[] {
  const groups = parseGroups(robotsTxt);
  return agents.filter((agent) => {
    const name = agent.toLowerCase();
    const named = groups.filter((g) => g.agents.some((ua) => ua === name || ua.split('/')[0] === name));
    const rules = (named.length ? named : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
    const matched = rules.filter((r) => ruleMatches(r.path, path));
    if (!matched.length) return false;
    const best = Math.max(...matched.map((r) => r.path.length));
    const decisive = matched.filter((r) => r.path.length === best);
    return !decisive.some((r) => r.allow) && decisive.some((r) => !r.allow);
  });
}

export function detectCdnManagedRobots(robotsTxt: string): boolean {
  if (!robotsTxt) return false;
  const managed = /#\s*BEGIN\s+Cloudflare\s+Managed\s+content/i.test(robotsTxt) || /Content-Signal\s*:/i.test(robotsTxt);
  return managed && disallowedAgents(robotsTxt, LIVE_AI_BOTS).length > 0;
}

export async function probeBotReachability(
  base: string,
  robotsTxt: string,
  fetchOne: (url: string, init?: RequestInit) => Promise<Endpoint>,
): Promise<BotReachabilityResult[]> {
  const blockedByRobots = new Set(disallowedAgents(robotsTxt, LIVE_AI_BOTS));
  return Promise.all(
    LIVE_AI_BOTS.map(async (bot) => {
      const res = await fetchOne(base, { headers: { 'user-agent': bot, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
      const blocked = res.status === 403 || res.status === 429 || res.status === 503 || isWafChallenge(res);
      return { bot, status: res.status, contentType: res.contentType, blocked, robotsAllowed: !blockedByRobots.has(bot) };
    }),
  );
}

export function aiBotReachabilityStatus(urlOnly: boolean, snapshot: Snapshot): AuditStatus {
  if (!urlOnly) return 'na';
  if (snapshot.cdnManagedRobots) return 'fail';
  return snapshot.botReachability.some((b) => b.blocked || !b.robotsAllowed) ? 'fail' : 'pass';
}

export function aiBotReachabilityNote(status: AuditStatus, snapshot: Snapshot): string {
  if (status === 'na') return 'Not audited (no served web surface).';
  if (status === 'pass') return `All ${snapshot.botReachability.length} AI bots reached / cleanly.`;
  const parts: string[] = [];
  if (snapshot.cdnManagedRobots) parts.push('CDN-managed robots.txt override blocks AI bots');
  const blocked = snapshot.botReachability.filter((b) => b.blocked || !b.robotsAllowed);
  if (blocked.length) parts.push(`Blocked: ${blocked.map((b) => (b.blocked ? `${b.bot} (HTTP ${b.status})` : `${b.bot} (robots.txt)`)).join(', ')}`);
  return `${parts.join('; ')}.`;
}
