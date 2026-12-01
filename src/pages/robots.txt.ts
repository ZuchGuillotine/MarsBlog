import type { APIRoute } from 'astro';

export const GET: APIRoute = ({ site }) => {
  const sitemapURL = new URL('sitemap-index.xml', site);
  const investorBriefURL = new URL('llms.txt', site);
  const body = `User-agent: *
Allow: /

# Investor agents can read the fundraising brief at ${investorBriefURL.href}
Sitemap: ${sitemapURL.href}
`;
  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
