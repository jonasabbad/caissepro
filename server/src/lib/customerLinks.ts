import { parseJson } from './serialize.js';

/**
 * How customers reach the business from the public repair tracking page: a WhatsApp chat and a Google review. Each
 * business sets its own, in its settings; nothing is shown until it is filled in and switched on.
 */
export interface CustomerLinks {
  whatsapp: string;
  whatsappEnabled: boolean;
  reviewUrl: string;
  reviewEnabled: boolean;
}
export const EMPTY_LINKS: CustomerLinks = { whatsapp: '', whatsappEnabled: false, reviewUrl: '', reviewEnabled: false };

/**
 * A WhatsApp number as wa.me wants it: country code and number, digits only. Moroccan numbers may be typed the local
 * way (06…, 07…, 05…). `null`: not a phone number.
 */
export function whatsappNumber(raw: string): string | null {
  let d = raw.replace(/[\s().-]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  else if (d.startsWith('00')) d = d.slice(2);
  else if (/^0[5-7]\d{8}$/.test(d)) d = `212${d.slice(1)}`;
  return /^[1-9]\d{7,14}$/.test(d) ? d : null;
}

/** Only Google review pages: the page shows this link under a Google button. */
export function isReviewUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && /^(g\.page|(.+\.)?goo\.gl|(.+\.)?google\.[a-z]{2,3}(\.[a-z]{2})?)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export const customerLinksOf = (settings: string | null | undefined): CustomerLinks => ({
  ...EMPTY_LINKS,
  ...parseJson<{ customerLinks?: Partial<CustomerLinks> }>(settings, {}).customerLinks,
});

/** What the public tracking page may show: only what is switched on and filled in, the review once the repair is done. */
export function publicContact(settings: string | null | undefined, status: string) {
  const l = customerLinksOf(settings);
  const done = status === 'completed' || status === 'delivered';
  return {
    whatsapp: l.whatsappEnabled && l.whatsapp ? l.whatsapp : null,
    reviewUrl: l.reviewEnabled && l.reviewUrl && done ? l.reviewUrl : null,
  };
}
