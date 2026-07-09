import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { reviewWithOpenRouter, formatFindingsMarkdown, hasCritical } from './openrouter.mjs';

const MARKER = '<!-- ai-security-review:full-repo -->';
const ISSUE_TITLE = '🔒 AI Security Audit (full repo)';
const TMP_FILE = '/tmp/ai-full-review-issue.md';
const MAX_CHARS_PER_CALL = 700_000; // ~ safety margin under a 1M-token context

function collectSourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectSourceFiles(full, acc);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

function buildChunks(files) {
  const chunks = [];
  let current = '';
  for (const file of files) {
    const content = readFileSync(file, 'utf-8');
    const block = `// FILE: ${relative(process.cwd(), file)}\n${content}\n\n`;
    if (current.length + block.length > MAX_CHARS_PER_CALL && current.length > 0) {
      chunks.push(current);
      current = '';
    }
    current += block;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function upsertIssue(body, shouldFail) {
  const repo = process.env.REPO;
  writeFileSync(TMP_FILE, body, 'utf-8');

  const openIssues = JSON.parse(
    execFileSync('gh', [
      'api',
      `repos/${repo}/issues`,
      '-X',
      'GET',
      '-f',
      'state=open',
      '-f',
      'labels=security,automated',
    ]).toString(),
  );
  // Match by marker, falling back to title — guards against picking up a
  // stale issue from a previous run that failed to write its body correctly.
  const existing = openIssues.find((i) => i.body?.includes(MARKER) || i.title === ISSUE_TITLE);

  if (existing) {
    execFileSync('gh', [
      'api',
      `repos/${repo}/issues/${existing.number}`,
      '-X',
      'PATCH',
      '-F',
      `body=@${TMP_FILE}`,
    ]);
    execFileSync('gh', [
      'api',
      `repos/${repo}/issues/${existing.number}/comments`,
      '-f',
      `body=Re-ran on ${new Date().toISOString()}${shouldFail ? ' — critical findings present.' : ' — no critical findings.'}`,
    ]);
  } else {
    execFileSync('gh', [
      'api',
      `repos/${repo}/issues`,
      '-f',
      `title=${ISSUE_TITLE}`,
      '-F',
      `body=@${TMP_FILE}`,
      '-f',
      'labels[]=security',
      '-f',
      'labels[]=automated',
    ]);
  }
}

async function main() {
  const model = process.env.AI_REVIEW_MODEL || 'deepseek/deepseek-v4-pro';
  const files = collectSourceFiles('src');
  const chunks = buildChunks(files);

  console.log(`Auditing ${files.length} source files in ${chunks.length} chunk(s).`);

  const allFindings = [];
  for (const [i, chunk] of chunks.entries()) {
    console.log(`Reviewing chunk ${i + 1}/${chunks.length} (${chunk.length} chars)...`);
    const findings = await reviewWithOpenRouter({
      userContent: `Perform a full security audit of this codebase (or this portion of it). For every controller, explicitly verify whether it should have an auth guard and whether it actually has one — the auth pattern is opt-in per-controller/per-route, not global.\n\n${chunk}`,
      model,
    });
    if (findings === null) {
      console.log('No OPENROUTER_API_KEY configured — skipping full-repo review.');
      return;
    }
    allFindings.push(...findings);
  }

  const body = formatFindingsMarkdown(allFindings, {
    title: ISSUE_TITLE,
    marker: MARKER,
  });

  const critical = hasCritical(allFindings);
  upsertIssue(body, critical);
  console.log(`Full-repo audit complete: ${allFindings.length} finding(s), critical=${critical}.`);

  if (critical) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Full-repo AI security review failed:', err);
  process.exitCode = 1;
});
