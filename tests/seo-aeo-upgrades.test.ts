import { describe, expect, it } from 'vitest';
import { auditFleet, auditTarget, formatFleetReport } from '../src/index.js';
import { detectCdnManagedRobots } from '../src/audit/bots.js';

describe('aigentify v0.6.0 upgrades', () => {
  it('detects MCP via /.well-known/mcp/server-card.json and /mcp (405 on GET)', async () => {
    const base = 'https://mcp-card.example';
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === base) {
        return new Response('<html><head><title>MCP Demo</title></head><body><h1>MCP Demo</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url === `${base}/.well-known/mcp/server-card.json`) {
        return new Response(JSON.stringify({ name: 'mcp-demo', transport: 'streamable-http' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === `${base}/mcp`) {
        return new Response('Method Not Allowed', { status: 405 });
      }
      return new Response('', { status: 404 });
    };

    const report = await auditTarget(base, { fetch: fetcher });
    expect(report.checks.find((c) => c.id === 'mcp')?.status).toBe('pass');
    expect(report.checks.find((c) => c.id === 'server-json')?.status).toBe('pass');
  });

  it('treats a 200 text/markdown homepage response to agents as crawler-reachable', async () => {
    const base = 'https://md-agent.example';
    const html = `<html><body><h1>Demo</h1><p>${'Detailed server-rendered HTML content. '.repeat(30)}</p></body></html>`;
    const md = '# Demo\n\nCompact markdown homepage for agents.';
    const fetcher: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const ua = new Headers(init?.headers).get('user-agent') ?? '';
      if (url === base) {
        if (ua === 'ora-agent') {
          return new Response(md, { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } });
        }
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('', { status: 404 });
    };

    const report = await auditTarget(base, { fetch: fetcher });
    expect(report.checks.find((c) => c.id === 'crawler-reachable')?.status).toBe('pass');
  });

  it('flags WAF challenge homepages as blocked and reports per-AI-bot blocks + CDN robots overrides', async () => {
    const base = 'https://blocked.example';
    const cfHtml = '<html><head><title>Attention Required! | Cloudflare</title></head><body>Sorry, you have been blocked</body></html>';
    const managedRobots = '# BEGIN Cloudflare Managed content\nUser-agent: GPTBot\nDisallow: /\nUser-agent: meta-webindexer\nDisallow: /\n';
    expect(detectCdnManagedRobots(managedRobots)).toBe(true);

    const fetcher: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const ua = new Headers(init?.headers).get('user-agent') ?? '';
      if (url === `${base}/robots.txt`) return new Response(managedRobots, { status: 200 });
      if (url === base && ua === 'ClaudeBot') return new Response(cfHtml, { status: 403, headers: { 'content-type': 'text/html' } });
      if (url === base) return new Response(cfHtml, { status: 403, headers: { 'content-type': 'text/html' } });
      return new Response('', { status: 404 });
    };

    const report = await auditTarget(base, { fetch: fetcher });
    expect(report.blocked).toBe(true);
    expect(report.cdnManagedRobots).toBe(true);
    const botCheck = report.checks.find((c) => c.id === 'ai-bot-reachability');
    expect(botCheck?.status).toBe('fail');
    expect(botCheck?.note).toMatch(/CDN-managed robots\.txt/i);
    expect(botCheck?.note).toMatch(/ClaudeBot \(HTTP 403\)/);
  });

  it('supports multi-domain fleet audits and table formatting', async () => {
    const siteA = 'https://a.example';
    const siteB = 'https://b.example';
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === siteA || url === siteB) {
        return new Response('<html><body><h1>Hello</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('', { status: 404 });
    };

    const fleet = await auditFleet([siteA, siteB], { concurrency: 2, fetch: fetcher });
    expect(fleet.targets).toBe(2);
    expect(fleet.blockedCount).toBe(0);
    const table = formatFleetReport(fleet);
    expect(table).toContain('Fleet audit: 2 target(s)');
    expect(table).toContain(siteA);
    expect(table).toContain(siteB);
  });
});
