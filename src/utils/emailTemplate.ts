import { escapeHtml, sanitizeHeaderValue } from './sanitize';

export interface AuditEmailFindingSummary {
  readonly category: string;
  readonly severity: string;
  readonly title: string;
  readonly evidence: string;
  readonly recommendation: string;
}

export interface AuditEmailTemplateInput {
  readonly workspaceName: string;
  readonly companyName: string;
  readonly domain: string;
  readonly performanceScore: number;
  readonly seoScore: number;
  readonly sslValid: boolean;
  readonly httpStatus: number | null;
  readonly responseTimeMs: number;
  readonly opportunityScore: number;
  readonly executedAtIso: string;
  readonly customMessage?: string;
  readonly auditEngine?: 'LEADSCOPE_V2' | 'GEMINI' | 'PAGESPEED';
  readonly lighthouseMetricsMeasured?: boolean;
  readonly overallGrade?: string | null;
  readonly aiSummary?: string | null;
  readonly aiOutreachAngle?: string | null;
  readonly aiFindings?: ReadonlyArray<AuditEmailFindingSummary>;
}

export interface RenderedAuditEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

function getScoreBadgeColor(score: number): string {
  if (score >= 80) return '#15803d';
  if (score >= 50) return '#b45309';
  return '#b91c1c';
}

export function renderAuditOutreachEmail(
  input: AuditEmailTemplateInput,
): RenderedAuditEmail {
  const safeWorkspace = escapeHtml(input.workspaceName);
  const safeCompany = escapeHtml(input.companyName);
  const safeDomain = escapeHtml(input.domain);
  const safeDate = escapeHtml(input.executedAtIso.slice(0, 10));
  const safeCustomMessage = input.customMessage
    ? escapeHtml(input.customMessage)
    : null;

  const sslLabel = input.sslValid ? 'Valid HTTPS' : 'Attention Required';
  const sslColor = input.sslValid ? '#15803d' : '#b91c1c';
  const perfColor = getScoreBadgeColor(input.performanceScore);
  const seoColor = getScoreBadgeColor(input.seoScore);
  const httpLabel = input.httpStatus !== null ? `HTTP ${input.httpStatus}` : 'Unreachable';

  const isV2Audit = input.auditEngine === 'LEADSCOPE_V2';
  const isGeminiAudit = input.auditEngine === 'GEMINI';
  const showLighthouseScores =
    input.lighthouseMetricsMeasured ?? (!isGeminiAudit);
  const safeAiSummary = input.aiSummary ? escapeHtml(input.aiSummary) : null;
  const safeOutreachAngle = input.aiOutreachAngle ? escapeHtml(input.aiOutreachAngle) : null;
  const topFindings = (input.aiFindings ?? []).slice(0, 4);
  const gradeLabel = input.overallGrade ? ` (Grade ${escapeHtml(input.overallGrade)})` : '';

  const subject = sanitizeHeaderValue(
    isV2Audit || isGeminiAudit
      ? `Website Audit & Optimization Report for ${input.companyName} (${input.domain})`
      : `Website Performance & Security Audit for ${input.companyName} (${input.domain})`,
  );

  const introParagraph = isV2Audit
    ? `We ran a comprehensive 10-category technical SEO, security, performance, and content audit on <strong>${safeDomain}</strong> and compiled prioritized optimization recommendations.`
    : isGeminiAudit
      ? `We reviewed <strong>${safeDomain}</strong> using independent SSL/HTTP diagnostics and an AI-assisted analysis of your live website content, structure, SEO metadata, accessibility, and conversion signals.`
      : `We ran an automated SSL, speed, and SEO diagnostic on <strong>${safeDomain}</strong> and identified concrete optimization opportunities to improve search visibility and visitor conversion.`;

  const customMessageHtml = safeCustomMessage
    ? `<tr>
         <td style="padding: 0 28px 20px 28px;">
           <div style="background-color:#f8fafc;border-left:4px solid #0f172a;padding:14px 16px;border-radius:4px;font-size:14px;line-height:1.5;color:#334155;">
             ${safeCustomMessage}
           </div>
         </td>
       </tr>`
    : '';

  const legacyScoreRowHtml = !showLighthouseScores
    ? ''
    : `<tr>
                    <td width="50%" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;text-align:center;">
                      <div style="font-size:12px;text-transform:uppercase;color:#64748b;font-weight:600;">Performance Score</div>
                      <div style="margin-top:6px;font-size:28px;font-weight:700;color:${perfColor};">${input.performanceScore}/100</div>
                    </td>
                    <td width="50%" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;text-align:center;">
                      <div style="font-size:12px;text-transform:uppercase;color:#64748b;font-weight:600;">Lighthouse SEO Score</div>
                      <div style="margin-top:6px;font-size:28px;font-weight:700;color:${seoColor};">${input.seoScore}/100</div>
                    </td>
                  </tr>`;

  const geminiFindingsHtml =
    (isV2Audit || isGeminiAudit) && (safeAiSummary || topFindings.length > 0 || safeOutreachAngle)
      ? `<tr>
           <td style="padding:0 28px 20px 28px;">
             <div style="border:1px solid #e2e8f0;border-radius:8px;padding:16px;background-color:#f8fafc;">
               <div style="font-size:12px;text-transform:uppercase;color:#64748b;font-weight:700;letter-spacing:0.04em;">
                 ${isV2Audit ? 'Verified Audit Findings & Recommendations' : 'AI Website Audit Findings (Gemini)'}
               </div>
               ${safeAiSummary ? `<p style="margin:8px 0 0 0;font-size:14px;line-height:1.5;color:#0f172a;">${safeAiSummary}</p>` : ''}
               ${
                 topFindings.length > 0
                   ? `<ul style="margin:12px 0 0 0;padding-left:18px;font-size:13px;line-height:1.5;color:#334155;">
                        ${topFindings
                          .map(
                            (f) =>
                              `<li style="margin-bottom:8px;"><strong>[${escapeHtml(f.severity)} &middot; ${escapeHtml(f.category)}] ${escapeHtml(f.title)}:</strong> ${escapeHtml(f.recommendation)} <span style="color:#64748b;">(Evidence: ${escapeHtml(f.evidence)})</span></li>`,
                          )
                          .join('')}
                      </ul>`
                   : ''
               }
               ${safeOutreachAngle ? `<p style="margin:12px 0 0 0;font-size:13px;line-height:1.5;color:#0f172a;border-top:1px solid #e2e8f0;padding-top:10px;">${safeOutreachAngle}</p>` : ''}
             </div>
           </td>
         </tr>`
      : '';

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f1f5f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
            <tr>
              <td style="background-color:#0f172a;padding:24px 28px;">
                <p style="margin:0;font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#94a3b8;font-weight:600;">
                  ${safeWorkspace} &bull; Powered by LeadPulse
                </p>
                <h1 style="margin:8px 0 0 0;font-size:22px;line-height:1.3;color:#ffffff;font-weight:700;">
                  Technical Domain Audit Report
                </h1>
                <p style="margin:6px 0 0 0;font-size:14px;color:#cbd5e1;">
                  Prepared for <strong>${safeCompany}</strong> (${safeDomain}) &middot; ${safeDate}
                </p>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 28px 16px 28px;font-size:15px;line-height:1.6;color:#334155;">
                Hello ${safeCompany} team,<br /><br />
                ${introParagraph}
              </td>
            </tr>
            ${customMessageHtml}
            <tr>
              <td style="padding:0 28px 24px 28px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;border-spacing:8px;">
                  ${legacyScoreRowHtml}
                  <tr>
                    <td width="50%" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;text-align:center;">
                      <div style="font-size:12px;text-transform:uppercase;color:#64748b;font-weight:600;">SSL / HTTPS Status</div>
                      <div style="margin-top:6px;font-size:16px;font-weight:700;color:${sslColor};">${sslLabel}</div>
                      <div style="margin-top:4px;font-size:12px;color:#64748b;">${escapeHtml(httpLabel)}</div>
                    </td>
                    <td width="50%" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;text-align:center;">
                      <div style="font-size:12px;text-transform:uppercase;color:#64748b;font-weight:600;">Response Time</div>
                      <div style="margin-top:6px;font-size:22px;font-weight:700;color:#0f172a;">${input.responseTimeMs} ms</div>
                      <div style="margin-top:4px;font-size:12px;color:#64748b;">${isV2Audit ? `SEO Audit Score: ${input.opportunityScore}/100${gradeLabel}` : `Opportunity Index: ${input.opportunityScore}/100`}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            ${geminiFindingsHtml}
            <tr>
              <td style="padding:0 28px 28px 28px;font-size:14px;line-height:1.6;color:#475569;">
                Reply directly to this email if you would like a 15-minute technical walkthrough of these findings and a prioritized remediation roadmap.
              </td>
            </tr>
            <tr>
              <td style="background-color:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 28px;font-size:12px;color:#64748b;">
                Sent by ${safeWorkspace} via LeadPulse SaaS.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const textLines = [
    `${input.workspaceName} — Technical Domain Audit Report`,
    `Prepared for: ${input.companyName} (${input.domain})`,
    `Audit Date: ${input.executedAtIso.slice(0, 10)}`,
    '',
    ...(input.customMessage ? [input.customMessage, ''] : []),
    ...(isV2Audit || isGeminiAudit
      ? [
          'Independently Measured Technical Data:',
          ...(showLighthouseScores
            ? [
                `- Performance Score : ${input.performanceScore}/100`,
                `- Lighthouse SEO    : ${input.seoScore}/100`,
              ]
            : []),
          `- SSL Status        : ${sslLabel} (${httpLabel})`,
          `- Response Time     : ${input.responseTimeMs} ms`,
          `- ${isV2Audit ? 'Overall SEO Score' : 'Opportunity Index'} : ${input.opportunityScore}/100${input.overallGrade ? ` (${input.overallGrade})` : ''}`,
          '',
          ...(input.aiSummary
            ? [
                isV2Audit
                  ? 'Executive Audit Summary:'
                  : 'AI Website Audit Summary (Gemini):',
                input.aiSummary,
                '',
              ]
            : []),
          ...(topFindings.length > 0
            ? [
                'Key Findings:',
                ...topFindings.map(
                  (f) => `- [${f.severity} | ${f.category}] ${f.title}: ${f.recommendation} (Evidence: ${f.evidence})`,
                ),
                '',
              ]
            : []),
          ...(input.aiOutreachAngle ? [input.aiOutreachAngle, ''] : []),
        ]
      : [
          'Key Diagnostic Metrics:',
          `- Performance Score : ${input.performanceScore}/100`,
          `- SEO Score         : ${input.seoScore}/100`,
          `- SSL Status        : ${sslLabel} (${httpLabel})`,
          `- Response Time     : ${input.responseTimeMs} ms`,
          `- Opportunity Index : ${input.opportunityScore}/100`,
          '',
        ]),
    'Reply to this email if you would like a quick technical walkthrough of these findings.',
  ];

  return {
    subject,
    html,
    text: textLines.join('\n'),
  };
}

