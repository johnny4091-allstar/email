// The first thing a person sees in the apps: no account yet.
import { html, Btn, Empty } from '../lib/ui.js';
import { openAddAccount } from './accounts.js';

export const Welcome = () => html`<${Empty} title="Welcome to Aerogram" text="Add your first mailbox to begin."><${Btn} kind="send" icon="plus" onClick=${() => openAddAccount()}>Add account<//><//>`;
