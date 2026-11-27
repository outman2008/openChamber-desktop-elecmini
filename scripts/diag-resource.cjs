const path = require('path');
// 指向已构建的 ElecMini SKU 目录；可用 OC_SKU_DIR 覆盖。
const SKU = process.env.OC_SKU_DIR || path.join(__dirname, '..', 'dist-v110-fixed', 'slim-win32-x64');
const { resourceUpdater } = require(path.join(SKU, 'runtime/modules/resource-updater.js'));

resourceUpdater.on('resource-checking', () => console.log('CHECKING'));
resourceUpdater.on('resource-available', (i) => console.log('AVAILABLE', JSON.stringify(i)));
resourceUpdater.on('resource-not-available', (i) => console.log('NOT-AVAILABLE', JSON.stringify(i)));
resourceUpdater.on('error', (e) => console.log('ERROR', (e && e.message) || e, '\nSTACK', (e && e.stack) || ''));
resourceUpdater.on('download-progress', (p) => console.log('PROGRESS', p && p.percent));
resourceUpdater.on('resource-downloaded', (i) => console.log('DOWNLOADED', JSON.stringify(i)));

resourceUpdater._setTransport(async (url) => {
  const res = await fetch(url, { cache: 'no-store', headers: { Connection: 'close' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  const buf = Buffer.from(await res.arrayBuffer());
  const t = String(res.headers.get('content-type') || '');
  console.log('FETCH', url, buf.length, 'bytes');
  return t.includes('json') || new URL(url).pathname.endsWith('.json') ? buf.toString('utf8') : buf;
});

resourceUpdater.setFeedURL('http://127.0.0.1:18767/update.json');
console.log('currentResourceCode =', resourceUpdater.currentResourceCode);
resourceUpdater
  .checkForResourceUpdates()
  .then(async (r) => {
    console.log('CHECK RESULT', JSON.stringify(r));
    const paths = await resourceUpdater.downloadResourceUpdate();
    console.log('DOWNLOAD PATHS', JSON.stringify(paths));
  })
  .catch((e) => console.log('THROW', e.message, '\nSTACK', e.stack));
