const defaults = {
  foldSelf: true, foldOther: false, foldFromOther: false, diag: false,
  foldPoll: true, foldImage: true, foldVideo: true, foldLink: true, foldQuote: true,
  foldBody: false, bodyLines: 3,
  surfaceHomeForYou: true, surfaceHomeFollowing: true,
  surfaceHomeOtherTab: true, surfaceProfile: true, surfaceDetail: true,
  surfaceSearch: true, surfaceNotifications: true, surfaceLists: true,
  surfaceBookmarks: true, surfaceCommunities: true, surfaceOther: true,
};
chrome.storage.sync.get([...Object.keys(defaults), 'foldMedia'], (stored) => {
  const v = { ...defaults, ...stored };
  if (stored.foldMedia !== undefined && stored.foldImage === undefined) {
    v.foldImage = stored.foldMedia;
    v.foldVideo = stored.foldMedia;
  }
  for (const k of Object.keys(defaults)) {
    const box = document.getElementById(k);
    if (box.type === 'number') {
      box.value = v[k];
      box.addEventListener('change', () =>
        chrome.storage.sync.set({ [k]: Number(box.value) || defaults[k] }));
    } else {
      box.checked = v[k];
      box.addEventListener('change', () => chrome.storage.sync.set({ [k]: box.checked }));
    }
  }
});

chrome.storage.local.get('xstfDiag', (v) => {
  if (v.xstfDiag) {
    document.getElementById('diagText').value = JSON.stringify(v.xstfDiag);
  }
});
document.getElementById('copyDiag').addEventListener('click', async () => {
  const text = document.getElementById('diagText');
  text.select();
  try { await navigator.clipboard.writeText(text.value); }
  catch { document.execCommand('copy'); }
  document.getElementById('copyDiag').textContent = 'コピーしたよ';
});

document.getElementById('version').textContent = 'version ' + chrome.runtime.getManifest().version;
