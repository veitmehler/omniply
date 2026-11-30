/**
 * The English the clinic's own readers write and speak (Veit, 2026-11-30).
 *
 * Voice bench 5: articles for an American author with a clinic in the
 * Dominican Republic came out with "car park", "flogging", "centres",
 * "favour", "fertiliser" and "GP". Nothing told the writer which English to
 * use, and our own instructions named "the reader's GP". The writer is now
 * told, from the practice's location, the same field the units and the
 * jurisdiction are read from.
 *
 * Most clients are in the United States, so American English is the default:
 * for a US location, for a country where English is not the first language,
 * and for a location we cannot read.
 */
import { measurementSystemFor } from './units'

const BY_COUNTRY: Array<[RegExp, string]> = [
  [/\b(?:Australia|Queensland|New South Wales|NSW|Victoria|Tasmania|Western Australia|South Australia|Northern Territory|ACT|Australian Capital Territory)\b/i, 'Australian English'],
  [/\bNew Zealand\b/i, 'New Zealand English'],
  [/\b(?:United Kingdom|UK|U\.K\.|Great Britain|England|Scotland|Wales|Northern Ireland)\b/i, 'British English'],
  [/\bIreland\b/i, 'Irish English'],
  [/\b(?:Canada|Ontario|Quebec|British Columbia|Alberta|Manitoba|Saskatchewan|Nova Scotia|New Brunswick|Newfoundland|Prince Edward Island)\b/i, 'Canadian English'],
  [/\bSouth Africa\b/i, 'South African English'],
  [/\bIndia\b/i, 'Indian English'],
  [/\b(?:Singapore|Hong Kong|Malaysia)\b/i, 'British English'],
]

/** The variety of English for a practice, from its free-text location ("Kawana, Queensland, Australia", "Miami, FL"). */
export function readerEnglishFor(geolocation: string | null | undefined): string {
  const g = (geolocation ?? '').trim()
  if (!g) return 'American English'
  // A US state settles it before a namesake abroad can ("Victoria, TX", "Wales, WI").
  if (measurementSystemFor(g) === 'imperial') return 'American English'
  for (const [re, name] of BY_COUNTRY) if (re.test(g)) return name
  return 'American English'
}

/** One line for the author's voice block, so every step that writes as the author spells as their readers do. */
export function englishLine(geolocation: string | null | undefined): string {
  return `You write in ${readerEnglishFor(geolocation)}: its spelling and its everyday words.`
}
