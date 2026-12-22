// The first thing a person sees in the apps: no account yet. The address can be typed at once.
import { html, useState, useEffect, useRef, Icon, Btn, Empty } from '../lib/ui.js';
import { providerById } from '../data/providers.js';
import { Address, openAddAccount, useWays } from './accounts.js';
import { valid } from './connect.js';

const BIG = [...['outlook', 'gmail', 'yahoo', 'icloud'].map(providerById), { ...providerById('imap'), name: 'Other', hint: 'Any other mail address' }];

export function Welcome() {
  const [email, setEmail] = useState(''), [picked, setPicked] = useState(null), [problem, setProblem] = useState(''), field = useRef(), ways = useWays();
  useEffect(() => { if (!matchMedia('(pointer: coarse)').matches) field.current.focus(); }, []); // on a phone the keyboard would cover the services
  const go = (id) => {
    const wrong = !email.trim() ? 'Type your email address first.' : !valid(email) ? 'Enter a full address, such as name@company.example.' : '';
    // Google and Microsoft ask on their own page who it is. "Other" is found out from the address, or chosen from the whole list.
    if (!email.trim() && id && (id === 'imap' || ways?.[id]?.signIn || ways?.[id]?.cannot)) return openAddAccount(id === 'imap' ? {} : { provider: id });
    if (!wrong) return openAddAccount({ email: email.trim(), provider: id === 'imap' ? null : id });
    setPicked(id === 'imap' ? null : id); setProblem(email.trim() || !id ? wrong : ''); field.current.focus();
  };
  return html`<main class="set set-add set-welcome"><${Empty} title="Welcome to Aerogram" text="All your mailboxes in one place. Type your address to begin.">
    <form onSubmit=${(e) => { e.preventDefault(); go(picked); }} novalidate>
      <${Address} field=${field} email=${email} picked=${picked} problem=${problem} ways=${ways} services=${BIG} cls="big" onType=${(v) => { setEmail(v); setProblem(''); if (valid(v)) setPicked(null); }} onPick=${go}><${Btn} kind="send" type="submit">Continue<//><//>
    </form>
    <p class="safe"><${Icon} n="lock" size=${16} /><span>Your mail travels directly between this device and your mail provider. Your password is kept on this device only.</span></p><//></main>`;
}
