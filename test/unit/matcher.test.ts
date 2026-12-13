import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matcher, targetTerms, termsRegex } from '../../src/shared/matcher.ts';
import { defaultSettings, newRule, effectiveSettings, normalizeSettings } from '../../src/shared/defaults.ts';
import type { Rule, Settings } from '../../src/shared/types.ts';

function m(rules: Partial<Rule>[], extra: Partial<Settings> = {}) {
  return new Matcher({ ...defaultSettings(), ...extra, rules: rules.map((r) => newRule(r)) });
}

test('replaces whole words only', () => {
  const x = m([{ from: 'Anna', to: 'Lena' }]);
  assert.equal(x.replace('Anna and Annahme and Hanna'), 'Lena and Annahme and Hanna');
});

test('hyphenated compounds are replaced', () => {
  assert.equal(m([{ from: 'Merkel', to: 'Scholz' }]).replace('die Merkel-Regierung'), 'die Scholz-Regierung');
});

test('default: any case, capitalization preserved', () => {
  const x = m([{ from: 'Alice', to: 'Zelda' }]);
  assert.equal(x.replace('Alice ALICE alice aLICE'), 'Zelda ZELDA zelda zelda');
});

test('preserve: written lowercase in the rule still capitalizes', () => {
  const x = m([{ from: 'alice', to: 'zelda' }]);
  assert.equal(x.replace('Alice alice ALICE'), 'Zelda zelda ZELDA');
});

test('preserve: word by word for multi-word names, inner capitals kept', () => {
  const x = m([{ from: 'Alice Smith', to: 'Zelda McQuark' }]);
  assert.equal(x.replace('Alice Smith, alice smith, ALICE SMITH, Alice smith'), 'Zelda McQuark, zelda mcquark, ZELDA MCQUARK, Zelda mcquark');
});

test('preserve: grammar forms keep their suffix casing', () => {
  const x = m([{ from: 'Anna', to: 'Moritz' }]);
  assert.equal(x.replace('ANNAS Buch, annas Buch', 'de'), "MORITZ' Buch, moritz' Buch");
});

test('smart case: as written and ALL CAPS, not lowercase', () => {
  const x = m([{ from: 'Alice', to: 'Bob', caseMode: 'smart' }]);
  assert.equal(x.replace('Alice ALICE alice'), 'Bob BOB alice');
});

test('exact case', () => {
  const x = m([{ from: 'Alice', to: 'Bob', caseMode: 'exact' }]);
  assert.equal(x.replace('Alice ALICE'), 'Bob ALICE');
});

test('multi-word names, any whitespace, longest match wins', () => {
  const x = m([
    { from: 'Alice', to: 'Bob' },
    { from: 'Alice Smith', to: 'Zelda Quark' },
  ]);
  assert.equal(x.replace('Alice Smith, Alice Smith and Alice'), 'Zelda Quark, Zelda Quark and Bob');
});

test('swaps do not chain', () => {
  const x = m([
    { from: 'Alice', to: 'Bob' },
    { from: 'Bob', to: 'Alice' },
  ]);
  assert.equal(x.replace('Alice met Bob'), 'Bob met Alice');
});

test('english possessives and plurals', () => {
  const x = m([{ from: 'Alice', to: 'James' }], {});
  assert.equal(x.replace("Alice's car, Alice’s bike", 'en'), "James's car, James’s bike");
  const y = m([{ from: 'Alice', to: 'James' }], { englishSibilantPossessive: "s'" });
  assert.equal(y.replace("Alice's car", 'en'), "James' car");
  const z = m([{ from: 'James', to: 'Bob' }]);
  assert.equal(z.replace("James' car and James's bike", 'en'), "Bob's car and Bob's bike");
  const fam = m([{ from: 'Smith', to: 'Jones' }]);
  assert.equal(fam.replace("the Smiths and the Smiths' house", 'en'), "the Joneses and the Joneses' house");
});

test('german genitive', () => {
  const x = m([{ from: 'Anna', to: 'Hans' }]);
  assert.equal(x.replace('Annas Buch und Anna’s Stift', 'de'), 'Hans\' Buch und Hans’ Stift');
  const y = m([{ from: 'Hans', to: 'Anna' }]);
  assert.equal(y.replace("Hans' Auto", 'de'), 'Annas Auto');
  const z = m([{ from: 'Max', to: 'Moritz' }]);
  assert.equal(z.replace("Max' Ball", 'de'), "Moritz' Ball");
});

test('german adjective forms', () => {
  const x = m([{ from: 'Merkel', to: 'Scholz' }]);
  assert.equal(
    x.replace("die Merkel'sche Politik, die merkelsche Ära, der Merkelschen Zeit", 'de'),
    "die Scholz'sche Politik, die scholzsche Ära, der Scholzschen Zeit",
  );
});

test('page language decides conflicting forms', () => {
  const x = m([{ from: 'Anna', to: 'Hans' }]);
  assert.equal(x.replace('Annas', 'de'), "Hans'");
  assert.equal(x.replace('Annas', 'en'), 'Hanses');
  assert.equal(x.replace('Annas', 'any'), 'Hanses'); // fallback en
  const y = m([{ from: 'Anna', to: 'Hans' }], { fallbackLanguage: 'de' });
  assert.equal(y.replace('Annas', 'any'), "Hans'");
});

test('grammar can be turned off per language', () => {
  const x = m([{ from: 'Anna', to: 'Hans', grammar: { en: false, de: false } }]);
  assert.equal(x.replace('Annas Anna', 'de'), 'Annas Hans');
});

test('compound prefix option', () => {
  const x = m([{ from: 'Merkel', to: 'Scholz', compoundPrefix: true }]);
  assert.equal(x.replace('Merkelregierung', 'de'), 'Scholzregierung');
});

test('custom extra forms win', () => {
  const x = m([{ from: 'Hans', to: 'Anna', extraForms: [{ from: 'Hansens', to: 'Annas' }] }]);
  assert.equal(x.replace('Hansens Hut', 'de'), 'Annas Hut');
});

test('umlauts and names with regex characters', () => {
  const x = m([
    { from: 'Jürgen', to: 'Ömer' },
    { from: 'J.R. (Junior)', to: 'Kid' },
  ]);
  assert.equal(x.replace('Jürgens Haus, JÜRGEN, J.R. (Junior)', 'de'), "Ömers Haus, ÖMER, Kid");
});

test('match coordinates', () => {
  const x = m([{ from: 'Alice', to: 'Bo' }]);
  assert.deepEqual(x.find('Hi Alice!'), [{ start: 3, end: 8, replacement: 'Bo' }]);
});

test('target terms and detection regex', () => {
  const s = { ...defaultSettings(), rules: [newRule({ from: 'Alice', to: 'Zelda' }), newRule({ from: 'X', to: 'Zelda Quark' })] };
  assert.deepEqual(targetTerms(s), ['zelda']);
  const re = termsRegex(targetTerms(s))!;
  assert.ok(re.test('name=ZELDA%27s'));
  assert.ok(re.test("Zelda's"));
  assert.ok(!re.test('mozelda'));
  const max = termsRegex(['max', 'moritz'])!;
  for (const yes of ["Max's", 'Maxes', 'MAX', "Moritz' Ball", 'Maxsche', 'a=max&b']) assert.ok(max.test(yes), yes);
  for (const no of ['maximum', 'Maxwell', 'climax', 'Moritzburg']) assert.ok(!max.test(no), no);
});

test('old "insensitive" setting and missing case mode migrate to preserve', () => {
  const s = normalizeSettings({ rules: [{ from: 'A', to: 'B', caseMode: 'insensitive' }, { from: 'C', to: 'D' }, { from: 'E', to: 'F', caseMode: 'smart' }] });
  assert.deepEqual(s.rules.map((r) => r.caseMode), ['preserve', 'preserve', 'smart']);
});

test('site settings apply to subdomains, most specific wins', () => {
  const s = {
    ...defaultSettings(),
    sites: { 'example.com': { enabled: false }, 'docs.example.com': { enabled: true, renderMode: 'font' as const } },
  };
  assert.equal(effectiveSettings(s, 'example.com').enabled, false);
  assert.equal(effectiveSettings(s, 'www.example.com').enabled, false);
  assert.equal(effectiveSettings(s, 'docs.example.com').enabled, true);
  assert.equal(effectiveSettings(s, 'a.docs.example.com').renderMode, 'font');
  assert.equal(effectiveSettings(s, 'notexample.com').enabled, true);
  assert.equal(effectiveSettings(s, 'example.com').renderMode, 'dom', 'unset keys use the default');
  assert.equal(effectiveSettings({ ...s, enabled: false }, 'docs.example.com').enabled, false, 'global off wins');
});

test('old list of disabled sites migrates to site settings', () => {
  const s = normalizeSettings({ excludedSites: ['example.com', ' https://foo.org/path ', ''] });
  assert.deepEqual(s.sites, { 'example.com': { enabled: false }, 'foo.org': { enabled: false } });
  assert.equal('excludedSites' in s, false);
});
