import { readFileSync } from 'node:fs';
import { prisma } from './prisma.js';

/**
 * `nameAs`: how an option reads in the name ("Avec câble" → "avec câble"); `noOther`: no typed option;
 * `showIf`: shown (and kept) only while another option has that value, e.g. the cable type once "Avec câble" is chosen.
 */
interface Attribute {
  key: string;
  label: string;
  options: string[];
  inName?: boolean;
  nameAs?: Record<string, string>;
  noOther?: boolean;
  showIf?: { key: string; value: string };
}
interface Template { key: string; label: string; categorySlugs: string[]; attributes: Attribute[] }

const BASE: Template[] = JSON.parse(readFileSync(new URL('../data/accessory-catalog.json', import.meta.url), 'utf8'));

/** Most options of its own a business sees per attribute (the latest used). */
const OWN_MAX = 12;

/**
 * Quick-add templates of a business: the built-in ones, plus the options its team typed on its own products
 * ("0.5m", "30W"…), so an option is entered once. Products record the template they were made with
 * (`variants.quickAdd`); only that business's products are read.
 */
export async function accessoryTemplates(tenantId: string): Promise<Template[]> {
  const products = await prisma.product.findMany({
    where: { tenantId, status: { not: 'archived' }, variants: { contains: '"quickAdd":' } },
    select: { variants: true },
    orderBy: { updatedAt: 'desc' },
    take: 1000,
  });
  const used = products.flatMap((p) => {
    try {
      return [JSON.parse(p.variants ?? '{}') as Record<string, unknown>];
    } catch {
      return [];
    }
  });
  return BASE.map((tpl) => {
    const mine = used.filter((v) => v.quickAdd === tpl.key);
    return {
      ...tpl,
      attributes: tpl.attributes.map((a) => {
        const known = new Set(a.options.map((o) => o.toLowerCase()));
        const own: string[] = [];
        for (const v of mine) {
          const value = typeof v[a.key] === 'string' ? (v[a.key] as string).trim() : '';
          if (!value || value.length > 40 || known.has(value.toLowerCase())) continue;
          known.add(value.toLowerCase());
          if (own.push(value) === OWN_MAX) break;
        }
        return { ...a, options: [...a.options, ...own] };
      }),
    };
  });
}
