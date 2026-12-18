import type { AuditOptions, FleetAuditEntry, FleetAuditReport } from './types.js';
import { auditTarget } from '../audit.js';

export interface FleetAuditOptions extends AuditOptions {
  concurrency?: number;
}

function normalizeTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('.')) return trimmed;
  return `https://${trimmed}`;
}

export async function auditFleet(rawTargets: string[], options: FleetAuditOptions = {}): Promise<FleetAuditReport> {
  const targets = rawTargets.map(normalizeTarget).filter(Boolean);
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, targets.length || 1));
  const results: FleetAuditEntry[] = new Array(targets.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < targets.length) {
      const idx = cursor;
      cursor += 1;
      const target = targets[idx];
      const report = await auditTarget(target, options);
      const blockedBots = (report.botReachability ?? [])
        .filter((b) => b.blocked || !b.robotsAllowed)
        .map((b) => b.bot);
      results[idx] = {
        target,
        score: report.score,
        blocked: Boolean(report.blocked),
        blockedReason: report.blockedReason,
        blockedBots,
        topGaps: report.gaps.map((g) => g.id),
        report,
      };
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const totalScore = results.reduce((sum, entry) => sum + entry.score, 0);
  const averageScore = results.length ? Math.round(totalScore / results.length) : 0;
  const blockedCount = results.filter((entry) => entry.blocked).length;
  return { targets: results.length, averageScore, blockedCount, results };
}
