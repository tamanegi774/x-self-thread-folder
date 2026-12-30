const defaults = { foldSelf: true, foldOther: false };
chrome.storage.sync.get(defaults, (v) => {
  for (const k of Object.keys(defaults)) {
    const box = document.getElementById(k);
    box.checked = v[k];
    box.addEventListener('change', () => chrome.storage.sync.set({ [k]: box.checked }));
  }
});

document.getElementById('version').textContent = 'version ' + chrome.runtime.getManifest().version;
