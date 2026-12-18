import type { AuditCheck, AuditReport, FleetAuditReport } from './types.js';

export function scoreAuditChecks(checks: AuditCheck[]): number {
  const relevant = checks.filter(item => item.status !== 'na');
  const total = relevant.reduce((sum, item) => sum + item.weight, 0);
  if (!total) return 0;
  const earned = relevant.reduce((sum, item) => sum + (item.status === 'pass' ? item.weight : item.status === 'warn' ? item.weight / 2 : 0), 0);
  return Math.round((earned / total) * 100);
}

export function formatAuditReport(report: AuditReport): string {
  const statusTag = report.blocked ? ' [BLOCKED]' : '';
  const lines = [`${report.target}: ${report.score}/100${statusTag}`, ''];
  if (report.blocked) {
    lines.push(`BLOCKED: ${report.blockedReason ?? 'WAF or bot-challenge page detected.'}`, '');
  }
  for (const item of report.checks) lines.push(`${item.status.toUpperCase().padEnd(4)}  ${item.id}: ${item.note}`);
  lines.push('', 'Gaps:');
  if (!report.gaps.length) lines.push('None.');
  else report.gaps.forEach((gap, index) => lines.push(`${index + 1}. ${gap.id}: ${gap.fix}`));
  return lines.join('\n');
}

export function formatFleetReport(fleet: FleetAuditReport): string {
  const header = [
    `Fleet audit: ${fleet.targets} target(s), avg ${fleet.averageScore}/100, blocked ${fleet.blockedCount}`,
    '',
    'Target | Score | Status | Blocked Bots | Top Gaps',
    '--- | --- | --- | --- | ---',
  ];
  const rows = fleet.results.map((entry) => {
    const status = entry.blocked ? 'BLOCKED' : 'OK';
    const bots = entry.blockedBots.length ? entry.blockedBots.join(', ') : '-';
    const gaps = entry.topGaps.length ? entry.topGaps.slice(0, 3).join(', ') : 'None';
    return `${entry.target} | ${entry.score}/100 | ${status} | ${bots} | ${gaps}`;
  });
  return [...header, ...rows].join('\n');
}
