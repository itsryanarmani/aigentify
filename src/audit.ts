import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AuditOptions, AuditReport, Endpoint, Snapshot } from './audit/types.js';
import { NO_EXTERNAL_DISCOVERY } from './audit/types.js';
import { ok, parseJson } from './audit/shared.js';
import { probeExternalDiscovery } from './audit/external.js';
import { auditGaps, buildChecks } from './audit/checks.js';
import { scoreAuditChecks } from './audit/report.js';
import { isWafChallenge } from './audit/signals.js';
import { detectCdnManagedRobots, probeBotReachability } from './audit/bots.js';
import { VERSION } from './constants.js';

export type { AuditStatus, AuditCheck, AuditGap, AuditReport, AuditOptions, BotReachabilityResult, FleetAuditEntry, FleetAuditReport } from './audit/types.js';
export { scoreAuditChecks, formatAuditReport, formatFleetReport } from './audit/report.js';

const SKIPPED = new Set(['.git', 'node_modules', 'dist', 'coverage', '.next', '_reference_geoaeo']);
const DEFAULT_UA = `Mozilla/5.0 (compatible; aigentify/${VERSION}; +https://github.com/itsryanarmani/aigentify)`;
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const EMPTY_EP: Endpoint = { status: 404, contentType: '', text: '' };

async function walkFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !SKIPPED.has(entry.name)) files.push(...await walkFiles(path.join(directory, entry.name)));
    else if (entry.isFile()) files.push(path.join(directory, entry.name));
  }
  return files;
}

async function readText(file: string | undefined): Promise<string> {
  if (!file) return '';
  try { return await readFile(file, 'utf8'); } catch { return ''; }
}

function findFile(files: string[], name: string): string | undefined {
  return files.find(file => {
    const normalized = file.replaceAll('\\', '/');
    return path.basename(normalized) === name || normalized.endsWith(`/${name}/route.ts`);
  });
}

function offerBlock(text: string): string {
  const match = /^#+\s*Offer\b/im.exec(text);
  if (!match || match.index === undefined) return '';
  const rest = text.slice(match.index);
  const nextHeading = /^#+\s+/m.exec(rest.slice(match[0].length));
  return nextHeading?.index === undefined ? rest : rest.slice(0, match[0].length + nextHeading.index);
}

function fileEndpoint(present: boolean, contentType: string, text: string): Endpoint {
  return { status: present ? 200 : 404, contentType, text };
}

async function directorySnapshot(directory: string): Promise<Snapshot> {
  const files = await walkFiles(directory);
  const agentsFile = findFile(files, 'AGENTS.md');
  const serverFile = findFile(files, 'server.json');
  const mcpFile = files.find(file => /(?:^|\/)\.mcp\.json$/.test(file.replaceAll('\\', '/')));
  const packageText = await readText(findFile(files, 'package.json'));
  const hasMcp = Boolean(mcpFile || serverFile || /"(?:aigentify|[^"\n]*mcp[^"\n]*)"\s*:/i.test(packageText));
  const [agentsText, serverText, llmsText, sitemapText, robotsText] = await Promise.all([
    readText(agentsFile), readText(serverFile), readText(findFile(files, 'llms.txt')), readText(findFile(files, 'sitemap.xml')), readText(findFile(files, 'robots.txt')),
  ]);
  const offerTexts = [agentsText, ...await Promise.all(files.filter(f => /\.(html?|json|jsonld|md|mdx|tsx|jsx|js|mjs|ts)$/.test(f)).map(readText))];
  const offerFiles = files.filter(f => /\.jsonld$|(?:^|\/)offer[^/]*\.(?:json|html?)$/i.test(f));
  const honestText = [offerBlock(agentsText), ...await Promise.all(offerFiles.map(readText))].join('\n');
  return {
    agents: fileEndpoint(Boolean(agentsFile), 'text/markdown', agentsText),
    server: fileEndpoint(Boolean(serverFile), 'application/json', serverText),
    mcp: fileEndpoint(hasMcp, '', ''), mcpCard: EMPTY_EP, mcpEndpoint: EMPTY_EP,
    home: { status: 200, contentType: 'text/plain', text: offerTexts.join('\n') },
    llms: fileEndpoint(Boolean(llmsText), 'text/plain', llmsText),
    sitemap: fileEndpoint(Boolean(sitemapText), 'application/xml', sitemapText),
    robots: fileEndpoint(Boolean(robotsText), 'text/plain', robotsText),
    wellKnown: EMPTY_EP, openapi: EMPTY_EP, agentsPage: EMPTY_EP, poppy: EMPTY_EP,
    notFound: EMPTY_EP, homeMarkdown: EMPTY_EP, homeAsAgent: EMPTY_EP, authMd: EMPTY_EP,
    apiCatalog: EMPTY_EP, agentCard: EMPTY_EP, aiPlugin: EMPTY_EP, external: NO_EXTERNAL_DISCOVERY,
    botReachability: [], cdnManagedRobots: detectCdnManagedRobots(robotsText), blocked: false,
    honestText, hasMcp, networkFailure: false, isUrl: false,
  };
}

async function fetchText(fetcher: typeof globalThis.fetch, url: string, init?: RequestInit): Promise<Endpoint> {
  try {
    const headers = new Headers(init?.headers);
    if (!headers.has('user-agent')) headers.set('user-agent', DEFAULT_UA);
    const response = await fetcher(url, { signal: AbortSignal.timeout(8000), ...init, headers });
    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => { outHeaders[key.toLowerCase()] = value; });
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', text: await response.text(), headers: outHeaders };
  } catch { return { status: 0, contentType: '', text: '', headers: {} }; }
}

function productName(agentCard: Endpoint, home: Endpoint): string | null {
  const card = parseJson(agentCard.text);
  if (card && typeof card.name === 'string' && card.name.trim()) return card.name.trim();
  const title = /<title[^>]*>([^<]{2,120})<\/title>/i.exec(home.text)?.[1]?.trim();
  return title ? title.split(/\s[|–—-]\s/)[0].trim() : null;
}

async function resolveHomeHtml(fetcher: typeof globalThis.fetch, base: string, rawHome: Endpoint): Promise<Endpoint> {
  if (!ok(rawHome.status) || !/(?:^|;)\s*text\/markdown\b/i.test(rawHome.contentType)) return rawHome;
  const htmlHome = await fetchText(fetcher, base, { headers: { 'user-agent': BROWSER_UA, accept: HTML_ACCEPT } });
  return ok(htmlHome.status) && htmlHome.text ? htmlHome : rawHome;
}

function detectMcp(server: Endpoint, mcp: Endpoint, mcpCard: Endpoint, mcpEndpoint: Endpoint): boolean {
  return ok(server.status) || ok(mcp.status) || ok(mcpCard.status) || ok(mcpEndpoint.status) || mcpEndpoint.status === 405;
}

async function urlSnapshot(target: string, fetcher: typeof globalThis.fetch): Promise<Snapshot> {
  const base = target.replace(/\/+$/, '');
  const missingPath = `${base}/aigentify-probe-${'x'.repeat(8)}-404`;
  const [agents, server, mcp, mcpCard, mcpEndpoint, rawHome, llms, sitemap, robots, wellKnown, wellKnownCard, openapi, agentsPage,
    notFound, homeMarkdown, homeAsAgent, authMd, apiCatalog, aiPlugin, poppy] = await Promise.all([
    fetchText(fetcher, `${base}/agents.md`), fetchText(fetcher, `${base}/server.json`), fetchText(fetcher, `${base}/.well-known/mcp`),
    fetchText(fetcher, `${base}/.well-known/mcp/server-card.json`), fetchText(fetcher, `${base}/mcp`),
    fetchText(fetcher, base, { headers: { accept: HTML_ACCEPT } }), fetchText(fetcher, `${base}/llms.txt`),
    fetchText(fetcher, `${base}/sitemap.xml`), fetchText(fetcher, `${base}/robots.txt`),
    fetchText(fetcher, `${base}/.well-known/agent.json`), fetchText(fetcher, `${base}/.well-known/agent-card.json`),
    fetchText(fetcher, `${base}/openapi.json`), fetchText(fetcher, `${base}/agents`), fetchText(fetcher, missingPath),
    fetchText(fetcher, base, { headers: { accept: 'text/markdown' } }), fetchText(fetcher, base, { headers: { 'user-agent': 'ora-agent' } }),
    fetchText(fetcher, `${base}/auth.md`), fetchText(fetcher, `${base}/.well-known/api-catalog`),
    fetchText(fetcher, `${base}/.well-known/ai-plugin.json`), fetchText(fetcher, `${base}/.well-known/poppy.json`),
  ]);
  const home = await resolveHomeHtml(fetcher, base, rawHome);
  const networkFailure = [agents, server, mcp, mcpCard, mcpEndpoint, home, llms, sitemap].every(i => i.status === 0);
  const blocked = !networkFailure && isWafChallenge(home);
  const [external, botReachability] = networkFailure
    ? [NO_EXTERNAL_DISCOVERY, []]
    : await Promise.all([
        probeExternalDiscovery(fetcher, base, productName(wellKnownCard, home)),
        probeBotReachability(base, robots.text, (url, init) => fetchText(fetcher, url, init)),
      ]);
  return {
    agents, server, mcp, mcpCard, mcpEndpoint, home, llms, sitemap, robots,
    wellKnown: ok(wellKnown.status) ? wellKnown : wellKnownCard, openapi, agentsPage, poppy,
    notFound, homeMarkdown, homeAsAgent, authMd, apiCatalog, agentCard: wellKnownCard, aiPlugin, external,
    botReachability, cdnManagedRobots: detectCdnManagedRobots(robots.text), blocked,
    blockedReason: blocked ? `HTTP ${home.status} WAF/bot-challenge page detected on ${base}` : undefined,
    honestText: [home.text, offerBlock(agents.text)].join('\n'),
    hasMcp: detectMcp(server, mcp, mcpCard, mcpEndpoint), networkFailure, isUrl: true,
  };
}

export async function auditTarget(target: string, options: AuditOptions = {}): Promise<AuditReport> {
  const targetStat = await stat(target).catch(() => undefined);
  const snapshot = targetStat?.isDirectory() ? await directorySnapshot(target) : await urlSnapshot(target, options.fetch ?? globalThis.fetch);
  const checks = buildChecks(snapshot);
  const report: AuditReport = { target, score: scoreAuditChecks(checks), checks, gaps: auditGaps(checks) };
  if (snapshot.blocked) { report.blocked = true; report.blockedReason = snapshot.blockedReason; }
  if (snapshot.botReachability.length) report.botReachability = snapshot.botReachability;
  if (snapshot.cdnManagedRobots) report.cdnManagedRobots = true;
  return report;
}
