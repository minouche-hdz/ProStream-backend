const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

const SECURITY_CONTEXT = `You are a senior application security engineer reviewing a NestJS backend (ProStream-backend).
Stack: NestJS, TypeORM/Postgres, JWT auth via @nestjs/passport, Redis cache, @nestjs/throttler.
Critical project context: authentication guards are applied MANUALLY per-controller/per-route via @UseGuards(JwtAuthGuard) — there is NO global APP_GUARD and NO @Public()-style opt-out. This means every new or existing controller must be checked individually for whether it should have a guard and whether it actually has one. This is the single most important thing to check.
The app also makes outbound calls to third-party services (Prowlarr, TMDB, AllDebrid) and serves files (HLS streaming segments) — check for SSRF, path traversal, and overly permissive CORS (e.g. hardcoded "Access-Control-Allow-Origin: *") in those flows.
Also flag: SQL/TypeORM injection, hardcoded secrets/credentials, unsafe deserialization, missing input validation on DTOs, and broken object-level authorization (IDOR).
Do NOT flag: missing rate limiting (throttler is already configured globally), missing DoS protections, or open-redirect issues — those are out of scope for this review.

Respond ONLY with a strict JSON object of this shape, no markdown fences, no prose outside the JSON:
{"findings": [{"file": "path/to/file.ts", "line": 12, "severity": "critical|high|medium|low", "category": "short-kebab-case-tag", "description": "what is wrong", "recommendation": "concrete fix"}]}
If there are no issues, respond with {"findings": []}.`;

export async function reviewWithOpenRouter({ userContent, model }) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.log('OPENROUTER_API_KEY is not set — skipping AI security review.');
    return null;
  }

  const response = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://github.com/minouche-hdz/ProStream-backend',
      'X-Title': 'ProStream-backend AI security review',
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SECURITY_CONTEXT },
        { role: 'user', content: userContent },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenRouter request failed: ${response.status} ${body}`);
  }

  const data = await response.json();
  const raw = data.choices?.[0]?.message?.content ?? '{"findings": []}';
  return parseFindings(raw);
}

function parseFindings(raw) {
  const cleaned = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed.findings) ? parsed.findings : [];
  } catch (err) {
    console.error('Failed to parse AI response as JSON:', err.message);
    console.error('Raw response:', raw);
    return [];
  }
}

const SEVERITY_EMOJI = { critical: '🔴', high: '🟠', medium: '🟡', low: '🔵' };
const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export function formatFindingsMarkdown(findings, { title, marker }) {
  if (findings.length === 0) {
    return `${marker}\n### ${title}\n\n✅ No security issues found.`;
  }

  const sorted = [...findings].sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9),
  );

  const rows = sorted
    .map((f) => {
      const emoji = SEVERITY_EMOJI[f.severity] ?? '⚪';
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      return `- ${emoji} **${(f.severity ?? 'unknown').toUpperCase()}** \`${f.category ?? 'general'}\` — \`${loc}\`\n  ${f.description}\n  > 💡 ${f.recommendation}`;
    })
    .join('\n\n');

  return `${marker}\n### ${title}\n\nFound **${findings.length}** potential issue(s):\n\n${rows}`;
}

export function hasCritical(findings) {
  return findings.some((f) => f.severity === 'critical');
}
