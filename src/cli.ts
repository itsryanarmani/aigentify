#!/usr/bin/env node
import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { auditFleet, auditTarget, formatAuditReport, formatFleetReport } from './audit.js';
import { PKG_NAME, VERSION } from './constants.js';
import { initProject } from './commands/init.js';
import { generateArtifact, type GeneratedArtifact } from './commands/gen.js';
import type { GenerateParams } from './generators/index.js';

const program = new Command();
program.name(PKG_NAME).version(VERSION).description('Audit and generate agent-native product surfaces.');

program
  .command('audit [targets...]')
  .description('Audit one or more local directories or live URLs.')
  .option('--fleet <file>', 'newline-delimited file of domains/URLs to audit')
  .option('--concurrency <n>', 'concurrent audits in fleet mode', '4')
  .option('--json', 'print JSON instead of the report')
  .option('--ci', 'exit non-zero when any score is below --min-score or target is blocked')
  .option('--min-score <n>', 'minimum passing score for --ci', '80')
  .action(async (targets: string[], options: { fleet?: string; concurrency: string; json?: boolean; ci?: boolean; minScore: string }) => {
    const list = [...targets];
    if (options.fleet) {
      const raw = await readFile(options.fleet, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const clean = line.replace(/#.*$/, '').trim();
        if (clean) list.push(clean);
      }
    }
    if (list.length === 0) list.push('.');
    const min = Number(options.minScore);
    if (list.length === 1 && !options.fleet) {
      const report = await auditTarget(list[0]);
      process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatAuditReport(report)}\n`);
      if (options.ci && (report.blocked || report.score < min)) {
        process.stderr.write(
          report.blocked
            ? `aigentify: target ${report.target} was blocked by WAF/bot challenge\n`
            : `aigentify: score ${report.score} is below the required ${min}\n`,
        );
        process.exitCode = 1;
      }
      return;
    }
    const fleet = await auditFleet(list, { concurrency: Number(options.concurrency) || 4 });
    process.stdout.write(options.json ? `${JSON.stringify(fleet, null, 2)}\n` : `${formatFleetReport(fleet)}\n`);
    if (options.ci) {
      const failing = fleet.results.filter((entry) => entry.blocked || entry.score < min);
      if (failing.length > 0) {
        process.stderr.write(`aigentify: ${failing.length}/${fleet.targets} target(s) failed (--min-score ${min})\n`);
        process.exitCode = 1;
      }
    }
  });

program.command('init').description('Write starter AGENTS.md and server.json into the current directory.').option('--force', 'overwrite existing files').action(async (options: { force?: boolean }) => {
  const result = await initProject({ directory: process.cwd(), force: options.force });
  process.stdout.write(`created ${result.created.length}, skipped ${result.skipped.length}\n`);
});

program.command('gen <artifact>').description('Generate an agent-native artifact.').option('-o, --out <path>', 'write to a file instead of stdout').option('--name <name>').option('--description <description>').option('--repository <url>').option('--mcp-url <url>').option('--npm-package <name>').option('--api-base-url <url>').option('--signup-url <url>').option('--price <price>').option('--price-currency <currency>').option('--framework <framework>', 'route framework, such as static or next', 'static').action(async (artifact: string, options: Record<string, string | undefined>) => {
  const offer = options.price === undefined && options.priceCurrency === undefined ? undefined : { price: options.price, priceCurrency: options.priceCurrency };
  const params = Object.fromEntries(Object.entries({ name: options.name, description: options.description, repository: options.repository, mcpUrl: options.mcpUrl, npmPackage: options.npmPackage, apiBaseUrl: options.apiBaseUrl, signupUrl: options.signupUrl, framework: options.framework, offer }).filter(([, value]) => value !== undefined));
  const content = await generateArtifact(artifact as GeneratedArtifact, process.cwd(), params as GenerateParams);
  if (options.out) { const { writeFile } = await import('node:fs/promises'); await writeFile(options.out, content, 'utf8'); }
  else process.stdout.write(content);
});

program.command('mcp').description('Run the MCP server over stdio.').action(async () => { const { startMcpServer } = await import('./mcp.js'); await startMcpServer(); });
program.parseAsync().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
