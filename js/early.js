// Runs before anything is drawn, in the apps only: the look of last time, so that nothing flashes, and a word when the start takes long.
(() => {
  const page = document.documentElement, app = window.aerogram;
  if (!app?.post && !window.AerogramLink) return;
  page.dataset.platform = app?.platform || 'android';
  let look = null;
  try { look = localStorage.getItem('aerogram-look'); } catch { /* switched off: it starts in the dark look */ }
  if (['dark', 'light', 'system'].includes(look)) {
    page.dataset.known = '';
    if (look === 'system') delete page.dataset.look; else page.dataset.look = look;
  }
  const say = (text, again) => {
    const at = document.querySelector('#app > p.boot');
    if (!at) return; // it has started
    at.textContent = text;
    if (!again) return;
    const button = at.appendChild(document.createElement('button'));
    button.type = 'button'; button.className = 'btn line'; button.textContent = 'Try again';
    button.onclick = () => location.reload();
  };
  setTimeout(say, 8000, 'Still opening your mailboxes. This can take a moment after an update.');
  setTimeout(say, 40000, 'Your mailboxes are not open yet. You can go on waiting, or try again.', true);
})();
