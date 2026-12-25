import { describe, expect, it } from 'vitest';
import { brandKey, dropHidden, dropRepeat, inferTemplate, isShown, mergeName, nameContains, normalizeOption, optionsOf, suggestedName, switchSpecs } from './quickAdd';
import { productSpecs } from './productSpecs';
import catalog from '../../../server/src/data/accessory-catalog.json';

const cable = {
  key: 'cable',
  label: 'Câble',
  categorySlugs: ['chargeurs-cables'],
  attributes: [
    { key: 'connecteur', label: 'Connecteur', options: ['Lightning', 'USB-C', 'USB-C vers USB-C'], inName: true },
    { key: 'longueur', label: 'Longueur', options: ['1m', '1.5m', '2m'], inName: true },
  ],
};
const charger = {
  key: 'chargeur',
  label: 'Chargeur',
  categorySlugs: ['chargeurs-cables'],
  attributes: [
    { key: 'puissance', label: 'Puissance', options: ['20W', '45W'], inName: true },
    { key: 'type', label: 'Type', options: ['Secteur', 'Sans fil'], inName: true },
  ],
};
const bank = {
  key: 'power-bank',
  label: 'Power Bank',
  categorySlugs: ['batteries-power-banks'],
  attributes: [
    { key: 'capacite', label: 'Capacité', options: ['10000 mAh'], inName: true },
    { key: 'puissance', label: 'Puissance', options: ['10W', '45W'], inName: true },
  ],
};
const templates = [cable, charger, bank];

describe('quick add: name', () => {
  it('follows the options in the type’s order, whatever the order of the clicks', () => {
    expect(suggestedName(cable, { longueur: '1.5m' })).toBe('Câble 1.5m');
    expect(suggestedName(cable, { longueur: '1.5m', connecteur: 'USB-C' })).toBe('Câble USB-C 1.5m');
    expect(suggestedName(null, {})).toBe('');
    // The brand comes after the type, once.
    expect(suggestedName(cable, { longueur: '1.5m', connecteur: 'USB-C' }, ' Anker ')).toBe('Câble Anker USB-C 1.5m');
    expect(suggestedName(cable, {}, 'Ugreen')).toBe('Câble Ugreen');
    expect(suggestedName(cable, { longueur: '1m' }, '')).toBe('Câble 1m');
  });

  it('says the brand once in the name, and compares brands loosely', () => {
    expect(dropRepeat('Écouteurs Oraimo Filaire Jack Oraimo', 'Oraimo')).toBe('Écouteurs Oraimo Filaire Jack');
    expect(dropRepeat('Écouteurs Oraimo Filaire Jack ORAIMO noir', 'Oraimo')).toBe('Écouteurs Oraimo Filaire Jack noir');
    // Not whole words, or absent: unchanged.
    expect(dropRepeat('Enceinte JBL JBLX', 'JBL')).toBe('Enceinte JBL JBLX');
    expect(dropRepeat('Câble 1m', 'Anker')).toBe('Câble 1m');
    expect(dropRepeat('Câble 1m', '')).toBe('Câble 1m');
    expect(brandKey(' Ánker  ')).toBe(brandKey('anker'));
    expect(brandKey('Anker')).not.toBe(brandKey('Ankor'));
  });
  it('does not repeat an option that is the type’s own name', () => {
    const glass = { label: 'Incassable', attributes: [{ key: 'type', options: ['Incassable', 'Céramique'], inName: true }] };
    expect(suggestedName(glass, { type: 'Incassable' })).toBe('Incassable');
    expect(suggestedName(glass, { type: 'Céramique' })).toBe('Incassable Céramique');
  });
  it('replaces its own text, and only that', () => {
    expect(mergeName('', '', 'Câble')).toBe('Câble');
    expect(mergeName('Câble USB-C', 'Câble USB-C', 'Câble USB-C 1.5m')).toBe('Câble USB-C 1.5m');
    // Words the user added around it stay.
    expect(mergeName('Câble USB-C Anker', 'Câble USB-C', 'Câble USB-C 1.5m')).toBe('Câble USB-C 1.5m Anker');
    expect(mergeName('Promo Câble USB-C 1m noir', 'Câble USB-C 1m', 'Câble USB-C 2m')).toBe('Promo Câble USB-C 2m noir');
  });
  it('never touches a name the user wrote', () => {
    expect(mergeName('Mon câble tressé', 'Câble USB-C', 'Câble USB-C 1.5m')).toBe('Mon câble tressé');
    // "Câble" inside "Câbles" is not the generated word.
    expect(mergeName('Câbles divers', 'Câble', 'Câble USB-C')).toBe('Câbles divers');
    expect(mergeName('Anker A8', '', 'Câble')).toBe('Anker A8');
  });
  it('is emptied with the type only when it is all generated', () => {
    expect(mergeName('Power Bank', 'Power Bank', '')).toBe('');
    expect(mergeName('Power Bank Anker', 'Power Bank', '')).toBe('Power Bank Anker');
  });
  it('finds a generated name as whole words', () => {
    expect([nameContains('Câble USB-C Anker', 'Câble USB-C'), nameContains('Câble USB-C2', 'Câble USB-C'), nameContains('x', '')]).toEqual([true, false, false]);
  });
});

describe('quick add: specs', () => {
  it('drops the previous type’s specs and keeps the others', () => {
    expect(switchSpecs({ brand: 'Anker', connecteur: 'USB-C', longueur: '1m' }, cable, charger)).toEqual({ brand: 'Anker' });
    expect(switchSpecs({ connecteur: 'USB-C' }, cable, null)).toEqual({});
  });
  it('keeps a value both types offer', () => {
    expect(switchSpecs({ puissance: '45W', type: 'Secteur' }, charger, bank)).toEqual({ puissance: '45W' });
    expect(switchSpecs({ puissance: '20W' }, charger, bank)).toEqual({});
  });
  it('accepts an option that is not listed, and shows it as a choice', () => {
    const [connector, length] = cable.attributes;
    expect([normalizeOption(connector, ' usb-c '), normalizeOption(length, '  0.5  m ')]).toEqual(['USB-C', '0.5 m']);
    expect(normalizeOption(length, 'x'.repeat(60))).toHaveLength(40);
    expect(optionsOf(length, { longueur: '3m' })).toEqual(['1m', '1.5m', '2m', '3m']);
    expect(optionsOf(length, { longueur: '1m' })).toEqual(length.options);
  });
});

describe('quick add: type of a saved product', () => {
  it('uses the recorded type first', () => {
    expect(inferTemplate(templates, 'chargeurs-cables', { name: 'Anker', variants: { quickAdd: 'chargeur' } })).toBe(charger);
  });
  it('recognises products saved before types were recorded', () => {
    expect(inferTemplate(templates, 'chargeurs-cables', { name: 'Câble USB-C 1m', variants: { connecteur: 'USB-C', longueur: '1m' } })).toBe(cable);
    expect(inferTemplate(templates, 'chargeurs-cables', { name: 'Rapide', variants: { puissance: '20W', type: 'Secteur' } })).toBe(charger);
    expect(inferTemplate(templates, 'batteries-power-banks', { name: 'Anker' })).toBe(bank);
  });
  it('does not guess when nothing points to one', () => {
    expect(inferTemplate(templates, 'chargeurs-cables', { name: 'charger 20 W', variants: null })).toBeNull();
    expect(inferTemplate(templates, '', { name: 'Support voiture' })).toBeNull();
  });
});

describe('specs shown', () => {
  it('translates labels and hides technical and empty ones', () => {
    const t = (k) => `<${k}>`;
    expect(productSpecs({ connecteur: 'USB-C', group: 'uuid', quickAdd: 'cable', color: '', condition: 'like_new', autre: 5 }, t)).toEqual([
      { key: 'connecteur', label: '<products.specs.connecteur>', value: 'USB-C' },
      { key: 'condition', label: '<products.condition>', value: '<products.conditions.likeNew>' },
      { key: 'autre', label: 'autre', value: '5' },
    ]);
    expect(productSpecs(null, t)).toEqual([]);
  });
});

describe('quick add: charger sold with its cable', () => {
  const chargeur = catalog.find((tpl) => tpl.key === 'chargeur');
  const [, , included, cableType] = chargeur.attributes;

  it('says in the name whether the cable is included, and which one', () => {
    expect(suggestedName(chargeur, { puissance: '25W', cableInclus: 'Sans câble' }, 'Samsung')).toBe('Chargeur Samsung 25W sans câble');
    expect(suggestedName(chargeur, { puissance: '25W', cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C' }, 'Samsung')).toBe(
      'Chargeur Samsung 25W avec câble USB-C vers USB-C',
    );
    expect(suggestedName(chargeur, { puissance: '20W', cableInclus: 'Avec câble', cableType: 'USB-C vers Lightning' }, 'Apple')).toBe(
      'Chargeur Apple 20W avec câble USB-C vers Lightning',
    );
    // A typed cable ("Other") reads the same way; nothing about the cable while none is chosen.
    expect(suggestedName(chargeur, { puissance: '20W', cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C 2m' })).toBe('Chargeur 20W avec câble USB-C vers USB-C 2m');
    expect(suggestedName(chargeur, { puissance: '20W' })).toBe('Chargeur 20W');
  });

  it('offers the cable types only once "Avec câble" is chosen, and forgets them otherwise', () => {
    expect(included.options).toEqual(['Sans câble', 'Avec câble']);
    expect(included.noOther).toBe(true);
    expect(cableType.options).toEqual(['USB-A vers USB-C', 'USB-C vers USB-C', 'USB-A vers Lightning', 'USB-C vers Lightning', 'USB-A vers Micro-USB']);
    expect(isShown(cableType, { cableInclus: 'Avec câble' })).toBe(true);
    expect(isShown(cableType, { cableInclus: 'Sans câble' })).toBe(false);
    expect(isShown(cableType, {})).toBe(false);
    expect(isShown(included, {})).toBe(true);
    // A hidden option is neither named nor saved.
    expect(suggestedName(chargeur, { puissance: '25W', cableInclus: 'Sans câble', cableType: 'USB-C vers USB-C' })).toBe('Chargeur 25W sans câble');
    expect(dropHidden(chargeur, { puissance: '25W', cableInclus: 'Sans câble', cableType: 'USB-C vers USB-C', quickAdd: 'chargeur' })).toEqual({
      puissance: '25W',
      cableInclus: 'Sans câble',
      quickAdd: 'chargeur',
    });
    expect(dropHidden(chargeur, { cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C' })).toEqual({ cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C' });
  });

  it('updates only its own words in a name the user completed, and leaves older chargers alone', () => {
    const before = suggestedName(chargeur, { puissance: '25W', cableInclus: 'Avec câble' }, 'Samsung');
    const after = suggestedName(chargeur, { puissance: '25W', cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C' }, 'Samsung');
    expect(mergeName(`${before} original`, before, after)).toBe('Chargeur Samsung 25W avec câble USB-C vers USB-C original');
    expect(mergeName('Mon chargeur rapide', before, after)).toBe('Mon chargeur rapide');
    // A charger saved before this option: still recognised, its specs untouched.
    expect(inferTemplate(catalog, 'chargeurs-cables', { name: 'Chargeur 20W Secteur', variants: { puissance: '20W', type: 'Secteur' } })?.key).toBe('chargeur');
    expect(dropHidden(chargeur, { puissance: '20W', type: 'Secteur' })).toEqual({ puissance: '20W', type: 'Secteur' });
  });

  it('labels the specs in every language', () => {
    const t = (k) => `<${k}>`;
    expect(productSpecs({ cableInclus: 'Avec câble', cableType: 'USB-C vers USB-C' }, t)).toEqual([
      { key: 'cableInclus', label: '<products.specs.cableInclus>', value: '<products.specs.cableWith>' },
      { key: 'cableType', label: '<products.specs.cableType>', value: 'USB-C vers USB-C' },
    ]);
    expect(productSpecs({ cableInclus: 'Sans câble' }, t)[0].value).toBe('<products.specs.cableNone>');
  });
});
