function t(key, substitutions) {
  try {
    const message = chrome.i18n.getMessage(key, substitutions);
    return message || key;
  } catch {
    return key;
  }
}

function applyDomI18n(root = document) {
  const lang = (chrome.i18n?.getUILanguage?.() || "en").split("-")[0];
  if (root.documentElement) {
    root.documentElement.lang = lang;
  }

  for (const element of root.querySelectorAll("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n);
  }

  for (const element of root.querySelectorAll("[data-i18n-aria]")) {
    element.setAttribute("aria-label", t(element.dataset.i18nAria));
  }
}
