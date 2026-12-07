try {
  var t = localStorage.getItem('mm-theme');
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
} catch {
  // Storage blocked: the system theme applies.
}
