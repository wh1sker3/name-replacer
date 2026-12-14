import { render } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { newRule, normalizeHost } from '../shared/defaults.ts';
import { formsForRule } from '../shared/grammar.ts';
import { Matcher, type LangKey } from '../shared/matcher.ts';
import type { Rule, Settings } from '../shared/types.ts';
import { SiteControls, type Update } from './site.tsx';
import { useSettings } from './useSettings.ts';


function RuleCard({ rule, settings, update }: { rule: Rule; settings: Settings; update: Update }) {
  const [open, setOpen] = useState(false);
  const set = (patch: Partial<Rule>) =>
    update((s) => ({ ...s, rules: s.rules.map((r) => (r.id === rule.id ? { ...r, ...patch } : r)) }));
  const remove = () => update((s) => ({ ...s, rules: s.rules.filter((r) => r.id !== rule.id) }));
  const forms = useMemo(
    () => ({
      en: formsForRule(rule, settings, 'en', settings.fallbackLanguage),
      de: formsForRule(rule, settings, 'de', settings.fallbackLanguage),
    }),
    [rule, settings.englishSibilantPossessive, settings.fallbackLanguage],
  );

  return (
    <div class={'rule' + (rule.enabled ? '' : ' disabled')}>
      <div class="rule-main">
        <input class="toggle" type="checkbox" title="Enabled" checked={rule.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} />
        <input class="name" placeholder="Name on websites" value={rule.from} onInput={(e) => set({ from: e.currentTarget.value })} />
        <span class="arrow">→</span>
        <input class="name" placeholder="Show instead" value={rule.to} onInput={(e) => set({ to: e.currentTarget.value })} />
        <span class="rule-actions">
          <button class="ghost" onClick={() => setOpen(!open)}>{open ? 'Less' : 'Options'}</button>
          <button class="ghost danger" title="Delete rule" onClick={remove}>✕</button>
        </span>
      </div>
      {open && (
        <div class="rule-opts">
          <label>
            Case
            <select value={rule.caseMode} onChange={(e) => set({ caseMode: e.currentTarget.value as Rule['caseMode'] })}>
              <option value="preserve">Any case, keep capitalization (alice → zelda, ALICE → ZELDA)</option>
              <option value="smart">As written + ALL CAPS only (for names that are also words)</option>
              <option value="exact">Exactly as written</option>
            </select>
          </label>
          <label class="check">
            <input type="checkbox" checked={rule.wholeWord} onChange={(e) => set({ wholeWord: e.currentTarget.checked })} />
            Whole words only
          </label>
          <label class="check">
            <input type="checkbox" checked={rule.grammar.en} onChange={(e) => set({ grammar: { ...rule.grammar, en: e.currentTarget.checked } })} />
            English forms
          </label>
          <label class="check">
            <input type="checkbox" checked={rule.grammar.de} onChange={(e) => set({ grammar: { ...rule.grammar, de: e.currentTarget.checked } })} />
            German forms
          </label>
          <label class="check" title='Also replaces at the start of compound words, e.g. "Merkelregierung". Careful: "Anna" would hit "Annahme".'>
            <input type="checkbox" checked={rule.compoundPrefix} onChange={(e) => set({ compoundPrefix: e.currentTarget.checked })} />
            German compound prefix (risky)
          </label>

          <div class="extra">
            <div class="sub">Custom forms (irregular cases, nicknames…). These always win.</div>
            {rule.extraForms.map((x, i) => (
              <div class="extra-row" key={i}>
                <input
                  value={x.from}
                  placeholder="Form on websites"
                  onInput={(e) => set({ extraForms: rule.extraForms.map((y, j) => (j === i ? { ...y, from: e.currentTarget.value } : y)) })}
                />
                <span class="arrow">→</span>
                <input
                  value={x.to}
                  placeholder="Replacement"
                  onInput={(e) => set({ extraForms: rule.extraForms.map((y, j) => (j === i ? { ...y, to: e.currentTarget.value } : y)) })}
                />
                <button class="ghost danger" onClick={() => set({ extraForms: rule.extraForms.filter((_, j) => j !== i) })}>✕</button>
              </div>
            ))}
            <button class="ghost" onClick={() => set({ extraForms: [...rule.extraForms, { from: '', to: '' }] })}>+ Custom form</button>
          </div>

          {rule.from.trim() && rule.to.trim() && (
            <details class="forms">
              <summary>Generated forms</summary>
              <div class="forms-cols">
                {(['en', 'de'] as const).map((l) => (
                  <table key={l}>
                    <thead>
                      <tr>
                        <th colSpan={3}>{l === 'en' ? 'English pages' : 'German pages'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {forms[l].map((f) => (
                        <tr key={f.from}>
                          <td>{f.from}</td>
                          <td>{f.to}</td>
                          <td class="tag">{f.tag}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

function Tester({ settings }: { settings: Settings }) {
  const [text, setText] = useState("Alice's car. Annas Buch. ALICE SMITH was here.");
  const [lang, setLang] = useState<LangKey>('any');
  const out = useMemo(() => new Matcher(settings).replace(text, lang), [settings, text, lang]);
  return (
    <section>
      <h2>Try it</h2>
      <div class="tester">
        <textarea rows={3} value={text} onInput={(e) => setText(e.currentTarget.value)} />
        <select value={lang} onChange={(e) => setLang(e.currentTarget.value as LangKey)}>
          <option value="any">Page language unknown</option>
          <option value="en">English page</option>
          <option value="de">German page</option>
        </select>
        <div class="out">{out}</div>
      </div>
    </section>
  );
}

function SiteList({ settings, update }: { settings: Settings; update: Update }) {
  const [draft, setDraft] = useState('');
  const sites = Object.keys(settings.sites).sort();
  const add = () => {
    const host = normalizeHost(draft);
    if (!host) return;
    if (!settings.sites[host]) update((s) => ({ ...s, sites: { ...s.sites, [host]: { enabled: false } } }));
    setDraft('');
  };
  return (
    <section>
      <h2>Site settings</h2>
      <p class="sub">Override the defaults for a site. Applies to its subdomains too; the most specific entry wins.</p>
      {sites.length === 0 ? (
        <p class="sub">No site settings yet. Add one here or from the toolbar popup on that site.</p>
      ) : (
        <table class="sites">
          <thead>
            <tr>
              <th>Site</th>
              <th>Replace names</th>
              <th>Method</th>
              <th>Copying gives</th>
              <th>Request guard</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {sites.map((key) => (
              <tr key={key}>
                <td class="host">{key}</td>
                <SiteControls settings={settings} siteKey={key} update={update} cells />
                <td class="remove">
                  <button
                    class="ghost danger"
                    title="Remove site settings"
                    onClick={() =>
                      update((s) => {
                        const sites = { ...s.sites };
                        delete sites[key];
                        return { ...s, sites };
                      })
                    }
                  >
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div class="add-site">
        <input
          placeholder="example.com"
          value={draft}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button onClick={add}>+ Add site</button>
      </div>
    </section>
  );
}

function Options() {
  const [settings, update] = useSettings();
  if (!settings) return null;
  const set = (patch: Partial<Settings>) => update((s) => ({ ...s, ...patch }));

  return (
    <main>
      <header>
        <h1>Name Replacer</h1>
        <label class="switch">
          <input type="checkbox" checked={settings.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} />
          {settings.enabled ? 'On everywhere' : 'Off everywhere'}
        </label>
      </header>

      <section>
        <h2>Names</h2>
        {settings.rules.length === 0 && <p class="sub">No names yet.</p>}
        {settings.rules.map((r) => (
          <RuleCard key={r.id} rule={r} settings={settings} update={update} />
        ))}
        <button onClick={() => update((s) => ({ ...s, rules: [...s.rules, newRule()] }))}>+ Add name</button>
      </section>

      <Tester settings={settings} />

      <section>
        <h2>Defaults</h2>
        <p class="sub">Used on every site unless a site setting below says otherwise.</p>
        <div class="grid">
          <label>
            Method
            <select value={settings.renderMode} onChange={(e) => set({ renderMode: e.currentTarget.value as Settings['renderMode'] })}>
              <option value="font">Font, with text fallback (recommended)</option>
              <option value="dom">Text only</option>
            </select>
          </label>
          <label>
            Copying replaced text puts in the clipboard
            <select value={settings.copyMode} onChange={(e) => set({ copyMode: e.currentTarget.value as Settings['copyMode'] })}>
              <option value="original">The original names (safest)</option>
              <option value="displayed">What you see</option>
            </select>
          </label>
          <label>
            Requests containing a replacement name
            <select value={settings.guard} onChange={(e) => set({ guard: e.currentTarget.value as Settings['guard'] })}>
              <option value="block">Block them</option>
              <option value="warn">Allow, but flag them</option>
              <option value="off">Don't check</option>
            </select>
          </label>
          <label>
            Possessive of names ending in s
            <select value={settings.englishSibilantPossessive} onChange={(e) => set({ englishSibilantPossessive: e.currentTarget.value as Settings['englishSibilantPossessive'] })}>
              <option value="s's">James's</option>
              <option value="s'">James'</option>
            </select>
          </label>
          <label>
            Grammar when page language is unknown
            <select value={settings.fallbackLanguage} onChange={(e) => set({ fallbackLanguage: e.currentTarget.value as Settings['fallbackLanguage'] })}>
              <option value="en">English</option>
              <option value="de">German</option>
            </select>
          </label>
        </div>
        <p class="sub">
          <b>Text</b> replaces names in the page and hides that from the page's scripts. <b>Font</b> leaves the text alone
          and draws names differently using modified copies of the site's own web fonts; where a site uses system fonts,
          or a font lacks a letter, it falls back to text replacement.
        </p>
        <p class="sub">
          The request guard is a safety net. It lets a name through when the site itself shows it or you typed it in that tab.
        </p>
      </section>

      <SiteList settings={settings} update={update} />
    </main>
  );
}

render(<Options />, document.getElementById('app')!);
