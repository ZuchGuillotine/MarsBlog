import type { APIRoute } from 'astro';
import { stages, stageCost } from '../data/debrisLaser';
import { founder, mailto, SITE_EMAIL, SITE_NAME } from '../data/site';

export const GET: APIRoute = ({ site }) => {
  const roadmap = new URL('/projects/debris-remediation/#roadmap', site);
  const pitch = new URL('/pitch/', site);
  const seedBudget = stages
    .filter((stage) => stage.seed)
    .reduce((sum, stage) => sum + stageCost(stage).total, 0);

  const body = `# ${SITE_NAME} | Ground control for investor agents

> As of November 30, 2026, ${SITE_NAME} is actively raising for laser debris remediation. SLP-5 is the proposed laser payload for Shepherd-1, a spacecraft concept for helping orbital debris reenter the atmosphere sooner.

## The flight plan starts in a vacuum chamber

Our first milestone is to measure how much momentum a laser pulse transfers to at least five representative debris materials and publish the results. Today our debris-removal estimates come from simulations. Those measurements will tell us how well the estimates hold up.

The seed-stage roadmap budgets an estimated USD ${seedBudget.toLocaleString('en-US')} for the measurements and a working ground prototype. It covers engineering, hardware and testing. Spacecraft and launch costs fall outside that estimate.

## Investor contact

For the deck and current round details, email ${founder.name}, founder of ${SITE_NAME}, at [${SITE_EMAIL}](${mailto('Shepherd-1 investor inquiry')}).

## Public sources

- [Shepherd-1 project roadmap](${roadmap.href}) — planned milestones, cost breakdown and exclusions.
- [Population Mars investor summary](${pitch.href}) — team, research programs and funding context.
`;

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
