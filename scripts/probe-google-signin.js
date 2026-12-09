(async () => {
  // Renderer-side probe: what does Google's sign-in page see and say?
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = {};

  const tab = createTab(
    'https://accounts.google.com/signin/v2/identifier?flowName=GlifWebSignIn&flowEntry=ServiceLogin'
  );
  await new Promise((resolve) => {
    tab.webview.addEventListener('did-stop-loading', resolve, { once: true });
  });
  await wait(3000);

  const env = await tab.webview.executeJavaScript(
    'JSON.stringify({ ua: navigator.userAgent, brands: (navigator.userAgentData || {}).brands || null, mobile: (navigator.userAgentData || {}).mobile, vendor: navigator.vendor, webdriver: navigator.webdriver, chromeObj: typeof window.chrome, plugins: navigator.plugins.length, langs: navigator.languages })'
  );
  out.env = JSON.parse(env);
  out.url = await tab.webview.executeJavaScript('location.href');
  out.textInitial = (await tab.webview.executeJavaScript('document.body.innerText')).slice(0, 900);

  // Google sometimes interposes a consent dialog first.
  const consented = await tab.webview.executeJavaScript(`
    (() => {
      const nodes = [...document.querySelectorAll('button, [role="button"], a')];
      const accept = nodes.find((n) => /accept all|i agree|agree to all/i.test(n.innerText || ''));
      if (accept) { accept.click(); return accept.innerText.trim(); }
      return null;
    })()
  `);
  out.consentClicked = consented;
  await wait(3000);

  out.filled = await tab.webview.executeJavaScript(`
    (() => {
      const input = document.querySelector('input[type="email"], input[name="identifier"]');
      if (!input) return 'no-email-input';
      input.focus();
      input.value = 'rechrome.browser.check@gmail.com';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const next = document.querySelector('#identifierNext button, #identifierNext [role="button"], #identifierNext');
      if (!next) return 'no-next-button';
      next.click();
      return 'submitted';
    })()
  `);
  await wait(5000);

  out.urlAfter = await tab.webview.executeJavaScript('location.href');
  out.textAfter = (await tab.webview.executeJavaScript('document.body.innerText')).slice(0, 1200);

  return JSON.stringify(out, null, 2);
})();
