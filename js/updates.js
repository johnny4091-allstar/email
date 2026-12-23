// New versions of the app, in words: for Preferences > About, and for the line above the content. The facts come from the engine (docs/UPDATES.md).

/** What About says and offers: { text, hint, busy, button }. `button` leads to installUpdate, or to checkUpdate where `check` is true. `when`: the last look, as text. */
export function updateWords(u, { android = false, when = '' } = {}) {
  const v = `Version ${u.version}`, kept = 'What you are writing is kept.';
  switch (u.state) {
    case 'off': return u.how === 'store' ? { text: 'Google Play brings new versions.' } : { text: 'This copy does not look for new versions.', hint: 'New versions have to be downloaded and installed by hand.' };
    case 'checking': return { text: 'Looking for a new version', busy: true };
    case 'available':
      if (u.how === 'page') return { text: `${v} is out.`, hint: 'This copy was not installed, so it cannot replace itself. Download the new one and use it instead. Your mail stays where it is.', button: 'Download' };
      return { text: `${v} is out.`, hint: u.automatic ? 'It is loaded when there is a connection that does not cost extra.' : '', button: 'Load now' };
    case 'loading': return { text: `${v} is being loaded: ${Math.floor(u.progress * 100)} %`, hint: 'You can go on working.', busy: true };
    case 'ready':
      if (android) return { text: `${v} is ready.`, hint: `Android asks you once more before it installs it. ${kept}`, button: 'Install' };
      return { text: `${v} is ready.`, hint: `${u.itself ? 'It is installed the next time Aerogram starts, or now. ' : ''}Aerogram closes for a few seconds and opens again. ${kept}`, button: 'Restart and update' };
    case 'installing': return { text: android ? 'Android asks you whether to install it.' : 'Aerogram closes now and opens again by itself.', busy: true };
    case 'failed': return { text: u.error, button: 'Try again', check: !u.version, page: !!u.page };
    default: return { text: 'There is nothing new to install.', hint: when ? `Last checked ${when}` : 'Not checked yet', button: 'Check now', check: true };
  }
}
const DAY = 86400000;
/** Is it time for the "Update available" window? later: { version, at }, when somebody chose Later. The same version is offered again after a day. */
export function offerNow(u, later, now = Date.now()) {
  if (!u?.version || !['available', 'ready'].includes(u.state)) return false;
  return later?.version !== u.version || !(now - later.at < DAY && now >= later.at);
}
/** What that window says: { text, button, busy, part }. wants: the person has pressed the button. */
export function offerWords(u, { android = false, wants = false } = {}) {
  if (u.state === 'loading') return { text: wants ? `Downloading: ${Math.floor(u.progress * 100)} %` : 'The new version is being downloaded.', part: Math.floor(u.progress * 100), busy: wants, button: 'Update now' };
  if (u.state === 'installing') return { text: android ? 'Android asks you whether to install it.' : 'Aerogram closes now and opens again by itself.', busy: true };
  if (u.state === 'failed') return { text: u.error, button: 'Try again' };
  if (u.how === 'page') return { text: 'Download the new version and use it instead of this one. Your mail stays where it is.', button: 'Download' };
  if (wants || u.state === 'checking') return { text: 'One moment', busy: true };
  return { text: `A new version is ready for you. ${android ? 'Android asks you once more before it installs it.' : 'Aerogram closes for a few seconds and opens again.'} Your mail and accounts stay as they are.`, button: 'Update now' };
}
/** The line above the content, or null. Without a person's choice to make there is none: with `itself` the new version just comes. */
export function updateLine(u, { android = false } = {}) {
  if (!u?.version || ['checking', 'loading', 'installing'].includes(u.state)) return null;
  const quiet = u.how === 'self' && u.automatic && (u.itself || u.state !== 'ready');
  if (quiet && !u.important && !u.stay) return null;
  const ready = u.state === 'ready', is = `Update available: version ${u.version}.`;
  return {
    key: `update ${u.version} ${ready}`, icon: 'download', does: 'update', button: 'Update', stay: u.stay,
    text: u.stay ? `This version of Aerogram is too old to be safe. ${is}` : u.important ? `${is} It is important, please do not wait long.` : is,
  };
}
