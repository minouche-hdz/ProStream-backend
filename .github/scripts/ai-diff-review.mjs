import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { reviewWithOpenRouter, formatFindingsMarkdown } from './openrouter.mjs';

const MARKER = '<!-- ai-security-review-bot -->';
const MAX_DIFF_CHARS = 300_000;
const TMP_FILE = '/tmp/ai-review-comment.md';

function getDiff(baseRef) {
  execFileSync('git', ['fetch', 'origin', baseRef, '--depth=1'], { stdio: 'inherit' });
  const diff = execFileSync(
    'git',
    ['diff', `origin/${baseRef}...HEAD`, '--', '.', ':!package-lock.json', ':!dist', ':!coverage'],
    { maxBuffer: 1024 * 1024 * 50 },
  ).toString();

  if (diff.length > MAX_DIFF_CHARS) {
    return `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[... diff truncated, ${diff.length - MAX_DIFF_CHARS} more characters omitted ...]`;
  }
  return diff;
}

function upsertPrComment(body) {
  const repo = process.env.REPO;
  const prNumber = process.env.PR_NUMBER;

  const existing = JSON.parse(
    execFileSync('gh', ['api', `repos/${repo}/issues/${prNumber}/comments`, '--paginate']).toString(),
  );
  const botComment = existing.find((c) => c.body?.includes(MARKER));

  writeFileSync(TMP_FILE, body, 'utf-8');

  if (botComment) {
    execFileSync('gh', [
      'api',
      `repos/${repo}/issues/comments/${botComment.id}`,
      '-X',
      'PATCH',
      '-F',
      `body=@${TMP_FILE}`,
    ]);
  } else {
    execFileSync('gh', [
      'api',
      `repos/${repo}/issues/${prNumber}/comments`,
      '-F',
      `body=@${TMP_FILE}`,
    ]);
  }
}

async function main() {
  const baseRef = process.env.BASE_REF;
  const model = process.env.AI_REVIEW_MODEL || 'deepseek/deepseek-v4-pro';

  const diff = getDiff(baseRef);
  if (!diff.trim()) {
    console.log('Empty diff — nothing to review.');
    return;
  }

  const findings = await reviewWithOpenRouter({
    userContent: `Review this pull request diff for security issues:\n\n${diff}`,
    model,
  });

  if (findings === null) {
    // No API key configured — skip silently, don't fail the PR.
    return;
  }

  const body = formatFindingsMarkdown(findings, {
    title: '🤖 AI Security Review',
    marker: MARKER,
  });

  upsertPrComment(body);
  console.log(`Posted AI security review with ${findings.length} finding(s).`);
}

main().catch((err) => {
  console.error('AI security review failed:', err);
  // Informational job — never block the PR on a tooling failure.
  process.exitCode = 0;
});
