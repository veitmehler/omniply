/**
 * The connector wording on the public pages (/agents, /privacy, /terms) is a draft until Veit has reviewed it
 * (review page of 2026-12-11). On production the three pages keep the text they had; staging and local builds
 * show the draft. To release it on his word: set this to true (or delete the gate, its uses and
 * app/agents/AgentsPageOctober.tsx).
 */
export const connectorWordingLive = process.env.VERCEL_ENV !== 'production'
