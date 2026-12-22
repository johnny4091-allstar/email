// Before the first paint: the look this person chose. Dark, like the app, when there is no choice.
{
  let look = 'dark';
  try { look = localStorage.getItem('look') || 'dark'; } catch { /* storage is switched off */ }
  if (look !== 'auto') document.documentElement.dataset.look = look;
}
