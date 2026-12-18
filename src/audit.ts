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

export type {
  AuditStatus,
  AuditCheck,
  AuditGap,
  AuditReport,
  AuditOptions,
  BotReachabilityResult,
  FleetAuditEntry,
  FleetAuditReport,
} from './audit/types.js';
export { scoreAuditChecks, formatAuditReport, formatFleetReport } from './audit/report.js';
export { auditFleet, type FleetAuditOptions } from './audit/fleet.js';

const SKIPPED = new Set(['.git', 'node_modules', 'dist', 'coverage', '.next', '_reference_geoaeo']);
const DEFAULT_UA = `Mozilla/5.0 (compatible; aigentify/${VERSION}; +https://github.com/itsryanarmani/aigentify)`;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const EMPTY_ENDPOINT: Endpoint = { status: 404, contentType: '', text: '' };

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

async function directorySnapshot(directory: string): Promise<Snapshot> {
  const files = await walkFiles(directory);
  const agentsFile = findFile(files, 'AGENTS.md');
  const serverFile = findFile(files, 'server.json');
  const mcpFile = files.find(file => /(?:^|\/)\.mcp\.json$/.test(file.replaceAll('\\', '/')));
  const packageFile = findFile(files, 'package.json');
  const packageText = await readText(packageFile);
  const hasMcpBin = /"(?:aigentify|[^"\n]*mcp[^"\n]*)"\s*:/i.test(packageText);
  const agentsText = await readText(agentsFile);
  const offerTexts = [agentsText, ...await Promise.all(files.filter(file => /\.(html?|json|jsonld|md|mdx|tsx|jsx|js|mjs|ts)$/.test(file)).map(readText))];
  const llmsFile = findFile(files, 'llms.txt');
  const sitemapFile = findFile(files, 'sitemap.xml');
  const robotsFile = findFile(files, 'robots.txt');
  const robotsText = await readText(robotsFile);
  const offerFiles = files.filter(file => /\.jsonld$|(?:^|\/)offer[^/]*\.(?:json|html?)$/i.test(file));
  const honestText = [offerBlock(agentsText), ...await Promise.all(offerFiles.map(readText))].join('\n');
  return {
    agents: { status: agentsFile ? 200 : 404, contentType: 'text/markdown', text: agentsText },
    server: { status: serverFile ? 200 : 404, contentType: 'application/json', text: await readText(serverFile) },
    mcp: { status: mcpFile || serverFile || hasMcpBin ? 200 : 404, contentType: '', text: '' },
    mcpCard: EMPTY_ENDPOINT,
    mcpEndpoint: EMPTY_ENDPOINT,
    home: { status: 200, contentType: 'text/plain', text: offerTexts.join('\n') },
    llms: { status: llmsFile ? 200 : 404, contentType: 'text/plain', text: await readText(llmsFile) },
    sitemap: { status: sitemapFile ? 200 : 404, contentType: 'application/xml', text: await readText(sitemapFile) },
    robots: { status: robotsFile ? 200 : 404, contentType: 'text/plain', text: robotsText },
    wellKnown: EMPTY_ENDPOINT, openapi: EMPTY_ENDPOINT, agentsPage: EMPTY_ENDPOINT,
    poppy: EMPTY_ENDPOINT, notFound: EMPTY_ENDPOINT, homeMarkdown: EMPTY_ENDPOINT, homeAsAgent: EMPTY_ENDPOINT,
    authMd: EMPTY_ENDPOINT, apiCatalog: EMPTY_ENDPOINT, agentCard: EMPTY_ENDPOINT,
    aiPlugin: EMPTY_ENDPOINT, external: NO_EXTERNAL_DISCOVERY,
    botReachability: [], cdnManagedRobots: detectCdnManagedRobots(robotsText), blocked: false,
    honestText, hasMcp: Boolean(mcpFile || serverFile || hasMcpBin), networkFailure: false, isUrl: false,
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

/** The product/brand name — from the A2A agent card, else the homepage <title>. */
function productName(agentCard: Endpoint, home: Endpoint): string | null {
  const card = parseJson(agentCard.text);
  if (card && typeof card.name === 'string' && card.name.trim()) return card.name.trim();
  const title = /<title[^>]*>([^<]{2,120})<\/title>/i.exec(home.text)?.[1]?.trim();
  return title ? title.split(/\s[|–—-]\s/)[0].trim() : null;
}

async function urlSnapshot(target: string, fetcher: typeof globalThis.fetch): Promise<Snapshot> {
  const base = target.replace(/\/+$/, '');
  const missingPath = `${base}/aigentify-probe-${'x'.repeat(8)}-404`;
  const [agents, server, mcp, mcpCard, mcpEndpoint, rawHome, llms, sitemap, robots, wellKnown, wellKnownCard, openapi, agentsPage,
    notFound, homeMarkdown, homeAsAgent, authMd, apiCatalog, aiPlugin, poppy] = await Promise.all([
    fetchText(fetcher, `${base}/agents.md`),
    fetchText(fetcher, `${base}/server.json`),
    fetchText(fetcher, `${base}/.well-known/mcp`),
    fetchText(fetcher, `${base}/.well-known/mcp/server-card.json`),
    fetchText(fetcher, `${base}/mcp`),
    fetchText(fetcher, base, { headers: { accept: HTML_ACCEPT } }),
    fetchText(fetcher, `${base}/llms.txt`),
    fetchText(fetcher, `${base}/sitemap.xml`),
    fetchText(fetcher, `${base}/robots.txt`),
    fetchText(fetcher, `${base}/.well-known/agent.json`),
    fetchText(fetcher, `${base}/.well-known/agent-card.json`),
    fetchText(fetcher, `${base}/openapi.json`),
    fetchText(fetcher, `${base}/agents`),
    fetchText(fetcher, missingPath),
    fetchText(fetcher, base, { headers: { accept: 'text/markdown' } }),
    fetchText(fetcher, base, { headers: { 'user-agent': 'ora-agent' } }),
    fetchText(fetcher, `${base}/auth.md`),
    fetchText(fetcher, `${base}/.well-known/api-catalog`),
    fetchText(fetcher, `${base}/.well-known/ai-plugin.json`),
    fetchText(fetcher, `${base}/.well-known/poppy.json`),
  ]);

  // If the homepage served text/markdown to our default UA, fetch HTML with a browser UA for HTML/JSON-LD checks.
  let home = rawHome;
  if (ok(rawHome.status) && /(?:^|;)\s*text\/markdown\b/i.test(rawHome.contentType)) {
    const htmlHome = await fetchText(fetcher, base, { headers: { 'user-agent': BROWSER_UA, accept: HTML_ACCEPT } });
    if (ok(htmlHome.status) && htmlHome.text) home = htmlHome;
  }

  const agentCard = wellKnownCard;
  const endpoints = [agents, server, mcp, mcpCard, mcpEndpoint, home, llms, sitemap];
  const networkFailure = endpoints.every((item) => item.status === 0);
  const wk = ok(wellKnown.status) ? wellKnown : wellKnownCard;
  const blocked = !networkFailure && isWafChallenge(home);
  const blockedReason = blocked ? `HTTP ${home.status} WAF/bot-challenge page detected on ${base}` : undefined;

  const [external, botReachability] = networkFailure
    ? [NO_EXTERNAL_DISCOVERY, []]
    : await Promise.all([
        probeExternalDiscovery(fetcher, base, productName(agentCard, home)),
        probeBotReachability(base, robots.text, (url, init) => fetchText(fetcher, url, init)),
      ]);

  const hasMcp =
    ok(server.status) ||
    ok(mcp.status) ||
    ok(mcpCard.status) ||
    ok(mcpEndpoint.status) ||
    mcpEndpoint.status === 405;

  return {
    agents, server, mcp, mcpCard, mcpEndpoint, home, llms, sitemap, robots, wellKnown: wk, openapi, agentsPage, poppy,
    notFound, homeMarkdown, homeAsAgent, authMd, apiCatalog, agentCard, aiPlugin, external,
    botReachability, cdnManagedRobots: detectCdnManagedRobots(robots.text), blocked, blockedReason,
    honestText: [home.text, offerBlock(agents.text)].join('\n'), hasMcp, networkFailure, isUrl: true,
  };
}

export async function auditTarget(target: string, options: AuditOptions = {}): Promise<AuditReport> {
  const targetStat = await stat(target).catch(() => undefined);
  const snapshot = targetStat?.isDirectory() ? await directorySnapshot(target) : await urlSnapshot(target, options.fetch ?? globalThis.fetch);
  const checks = buildChecks(snapshot);
  const gaps = auditGaps(checks);
  const report: AuditReport = { target, score: scoreAuditChecks(checks), checks, gaps };
  if (snapshot.blocked) {
    report.blocked = true;
    report.blockedReason = snapshot.blockedReason;
  }
  if (snapshot.botReachability.length > 0) {
    report.botReachability = snapshot.botReachability;
  }
  if (snapshot.cdnManagedRobots) {
    report.cdnManagedRobots = true;
  }
  return report;
}
