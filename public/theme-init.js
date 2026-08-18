'use strict';

(function initializeTheme() {
  const allowedThemes = new Set(['system', 'light', 'dark']);
  const media = window.matchMedia('(prefers-color-scheme: dark)');

  function savedTheme() {
    const value = localStorage.getItem('system-share-theme') || 'system';
    return allowedThemes.has(value) ? value : 'system';
  }

  function applyTheme(theme, persist = false) {
    const preference = allowedThemes.has(theme) ? theme : 'system';
    const resolved = preference === 'system' ? (media.matches ? 'dark' : 'light') : preference;
    document.documentElement.dataset.theme = preference;
    document.documentElement.dataset.resolvedTheme = resolved;
    if (persist) localStorage.setItem('system-share-theme', preference);
    document.querySelectorAll('input[name="theme"]').forEach((input) => {
      input.checked = input.value === preference;
    });
  }

  applyTheme(savedTheme());
  media.addEventListener('change', () => {
    if (savedTheme() === 'system') applyTheme('system');
  });

  document.addEventListener('DOMContentLoaded', () => {
    const dialog = document.querySelector('#settingsDialog');
    const deviceName = document.querySelector('#settingsDeviceName');
    document.querySelectorAll('input[name="theme"]').forEach((input) => input.addEventListener('change', () => {
      if (input.checked) applyTheme(input.value, true);
    }));
    window.addEventListener('system-share:settings', () => {
      applyTheme(savedTheme());
      deviceName.textContent = document.querySelector('#identity')?.textContent || localStorage.getItem('system-share-name') || 'This laptop';
      if (!dialog.open) dialog.showModal();
    });
    document.querySelector('#renameDevice').addEventListener('click', () => {
      dialog.close();
      window.openConnectDialog?.();
    });
  });
})();
