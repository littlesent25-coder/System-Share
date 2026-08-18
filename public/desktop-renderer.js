'use strict';

(function initializeDesktopControls() {
  document.addEventListener('DOMContentLoaded', async () => {
    const desktop = window.systemShareDesktop;
    if (!desktop?.isDesktop) return;

    const section = document.querySelector('#desktopSettings');
    const launchToggle = document.querySelector('#launchAtLogin');
    const version = document.querySelector('#desktopVersion');
    const hideButton = document.querySelector('#hideToTray');
    section.hidden = false;

    try {
      const settings = await desktop.getSettings();
      launchToggle.checked = settings.launchAtLogin;
      version.textContent = `Desktop ${settings.version}`;
    } catch {
      launchToggle.disabled = true;
    }

    launchToggle.addEventListener('change', async () => {
      launchToggle.disabled = true;
      try {
        launchToggle.checked = await desktop.setLaunchAtLogin(launchToggle.checked);
      } finally {
        launchToggle.disabled = false;
      }
    });
    hideButton.addEventListener('click', () => desktop.hideToTray());
  });
})();
