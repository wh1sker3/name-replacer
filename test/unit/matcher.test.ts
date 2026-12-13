import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matcher, targetTerms, termsRegex } from '../../src/shared/matcher.ts';
import { defaultSettings, newRule, isSiteExcluded } from '../../src/shared/defaults.ts';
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

test('smart case: as written and ALL CAPS, not lowercase', () => {
  const x = m([{ from: 'Alice', to: 'Bob' }]);
  assert.equal(x.replace('Alice ALICE alice'), 'Bob BOB alice');
});

test('insensitive case adapts output', () => {
  const x = m([{ from: 'Alice', to: 'Bob', caseMode: 'insensitive' }]);
  assert.equal(x.replace('Alice ALICE alice aLiCe'), 'Bob BOB bob Bob');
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

test('site exclusion matches subdomains', () => {
  const s = { ...defaultSettings(), excludedSites: ['example.com'] };
  assert.ok(isSiteExcluded(s, 'example.com'));
  assert.ok(isSiteExcluded(s, 'docs.example.com'));
  assert.ok(!isSiteExcluded(s, 'notexample.com'));
});
