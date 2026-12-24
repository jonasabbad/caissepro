/**
 * Which phone this is, from what its browser tells: the User-Agent and, on Android Chrome / Edge / Samsung Internet,
 * the User-Agent Client Hints the phone app sends (`model`, `platformVersion`).
 *
 * Never a guess. What the browser does not say is left out:
 * - iPhone and iPad browsers never give the model (Apple's privacy rule): "Apple iPhone", with the iOS version.
 * - Android Chrome hides the model and freezes the version in its User-Agent ("Android 10; K"); the client hints give
 *   the real ones. A model code is turned into a name only from the table below (codes checked one by one); any other
 *   code is shown as it is (e.g. "23090RA98G"), with the brand only when the name itself says it.
 */

export type DeviceHints = { model?: string | null; platformVersion?: string | null; touch?: boolean | null };
export type DeviceInfo = {
  brand: string | null; // Apple, Samsung, Google…
  model: string | null; // iPhone, Galaxy S24 Ultra, Pixel 8 Pro, 23090RA98G…
  modelCode: string | null; // what the phone reported, when a name was found for it (SM-S928B)
  exact: boolean; // true when the exact model is known
  os: string | null; // iOS, iPadOS, Android…
  osVersion: string | null;
  label: string; // "Samsung Galaxy S24 Ultra", "Apple iPhone", "Android · 23090RA98G", "" when nothing is known
};

/** Samsung model codes (SM-<letter><3 digits>, followed by a region letter): checked against Samsung's own listings. */
const SAMSUNG: Record<string, string> = {
  S938: 'Galaxy S25 Ultra', S936: 'Galaxy S25+', S931: 'Galaxy S25',
  S928: 'Galaxy S24 Ultra', S926: 'Galaxy S24+', S921: 'Galaxy S24', S721: 'Galaxy S24 FE',
  S918: 'Galaxy S23 Ultra', S916: 'Galaxy S23+', S911: 'Galaxy S23', S711: 'Galaxy S23 FE',
  S908: 'Galaxy S22 Ultra', S906: 'Galaxy S22+', S901: 'Galaxy S22',
  G998: 'Galaxy S21 Ultra', G996: 'Galaxy S21+', G991: 'Galaxy S21', G990: 'Galaxy S21 FE',
  A556: 'Galaxy A55', A546: 'Galaxy A54', A536: 'Galaxy A53',
  A356: 'Galaxy A35', A346: 'Galaxy A34', A336: 'Galaxy A33',
  A256: 'Galaxy A25', A245: 'Galaxy A24', A235: 'Galaxy A23',
  A156: 'Galaxy A15 5G', A155: 'Galaxy A15', A146: 'Galaxy A14 5G', A145: 'Galaxy A14', A135: 'Galaxy A13',
  A057: 'Galaxy A05s', A055: 'Galaxy A05',
  F956: 'Galaxy Z Fold6', F946: 'Galaxy Z Fold5', F936: 'Galaxy Z Fold4',
  F741: 'Galaxy Z Flip6', F731: 'Galaxy Z Flip5', F721: 'Galaxy Z Flip4',
};

/** Brands that a model name itself spells out (the phone reports its marketing name, e.g. "Redmi Note 13 Pro"). */
const NAMED: [RegExp, string][] = [
  [/^Pixel\b/i, 'Google'],
  [/^Galaxy\b/i, 'Samsung'],
  [/^(Redmi|POCO|Xiaomi|Mi)\b/i, 'Xiaomi'],
  [/^moto\b|^Motorola\b/i, 'Motorola'],
  [/^Nokia\b/i, 'Nokia'],
  [/^OnePlus\b/i, 'OnePlus'],
  [/^Infinix\b/i, 'Infinix'],
  [/^TECNO\b/i, 'TECNO'],
  [/^itel\b/i, 'itel'],
  [/^HONOR\b/i, 'Honor'],
  [/^HUAWEI\b/i, 'Huawei'],
  [/^realme\b/i, 'realme'],
  [/^OPPO\b/i, 'OPPO'],
  [/^vivo\b/i, 'vivo'],
];

const clean = (s: string | null | undefined) => (s ?? '').replace(/[^\p{L}\p{N} ._+()\-]/gu, '').trim().slice(0, 60) || null;
/** "14.0.0" → "14", "17_5_1" → "17.5.1" */
const version = (v: string | null | undefined) => {
  const s = (v ?? '').replace(/_/g, '.').match(/^\d+(\.\d+)*/)?.[0];
  return s ? s.replace(/(\.0)+$/, '') : null;
};

function androidModel(raw: string | null): Pick<DeviceInfo, 'brand' | 'model' | 'modelCode' | 'exact'> {
  if (!raw) return { brand: null, model: null, modelCode: null, exact: false };
  const sm = raw.match(/^SM-([A-Z]\d{3})[A-Z0-9]*$/i);
  if (sm) {
    const name = SAMSUNG[sm[1].toUpperCase()];
    return name ? { brand: 'Samsung', model: name, modelCode: raw.toUpperCase(), exact: true } : { brand: 'Samsung', model: raw.toUpperCase(), modelCode: null, exact: true };
  }
  for (const [re, brand] of NAMED) {
    if (!re.test(raw)) continue;
    // "Xiaomi 14", "HUAWEI P60": the brand is not repeated in the model.
    const model = raw.toLowerCase().startsWith(brand.toLowerCase() + ' ') ? raw.slice(brand.length + 1) : raw;
    return { brand, model, modelCode: null, exact: true };
  }
  return { brand: null, model: raw, modelCode: null, exact: true }; // a code we have no name for: shown as it is
}

export function describeDevice(ua: string | null | undefined, hints: DeviceHints | null | undefined = {}): DeviceInfo {
  const s = ua ?? '';
  const h = hints ?? {};
  let info: Omit<DeviceInfo, 'label'> = { brand: null, model: null, modelCode: null, exact: false, os: null, osVersion: null };

  if (/iPhone/.test(s)) {
    info = { ...info, brand: 'Apple', model: 'iPhone', os: 'iOS', osVersion: version(s.match(/iPhone OS ([\d_]+)/)?.[1]) };
  } else if (/iPad/.test(s) || (/Macintosh/.test(s) && h.touch)) {
    // iPadOS Safari presents itself as a Mac; the phone app adds that the screen is a touch screen.
    info = { ...info, brand: 'Apple', model: 'iPad', os: 'iPadOS', osVersion: version(s.match(/(?:CPU OS|Version\/)([\d_.]+)/)?.[1]) };
  } else if (/Android/.test(s)) {
    const uaModel = s.match(/Android [\d.]+; (?:[a-z]{2}[-_][A-Za-z]{2}; )?([^;)]+?)(?: Build[/;]|\))/)?.[1]?.trim();
    const frozen = uaModel === 'K'; // Chrome's reduced User-Agent: model and version are placeholders
    const model = clean(h.model) ?? (uaModel && !frozen ? clean(uaModel) : null);
    info = { ...info, ...androidModel(model), os: 'Android', osVersion: version(h.platformVersion) ?? (frozen ? null : version(s.match(/Android ([\d.]+)/)?.[1])) };
  } else if (/Windows NT/.test(s)) {
    info = { ...info, os: 'Windows' };
  } else if (/Mac OS X/.test(s)) {
    info = { ...info, brand: 'Apple', model: 'Mac', os: 'macOS' };
  }

  const label = info.brand && info.model ? `${info.brand} ${info.model}` : info.model ? `${info.os ?? ''} · ${info.model}`.replace(/^ · /, '') : (info.brand ?? info.os ?? '');
  return { ...info, label };
}

/** The hints a phone sends, checked: short plain strings only. */
export function parseHints(raw: unknown): DeviceHints | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    return { model: clean(typeof v.model === 'string' ? v.model : null), platformVersion: version(typeof v.platformVersion === 'string' ? v.platformVersion : null), touch: v.touch === true };
  } catch {
    return null;
  }
}
