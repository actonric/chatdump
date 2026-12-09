const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('every asset the tray loads is packaged into the build', () => {
  const tray = fs.readFileSync(path.join(root, 'src', 'tray.js'), 'utf8');
  const named = [...tray.matchAll(/'(tray-windows\.png|iconTemplate[\w-]*\.png)'/g)].map(
    (m) => m[1],
  );
  assert.ok(named.includes('tray-windows.png'));
  for (const name of named) {
    assert.ok(
      pkg.build.files.includes(`assets/${name}`),
      `assets/${name} is missing from build.files`,
    );
    assert.ok(fs.existsSync(path.join(root, 'assets', name)), `assets/${name} does not exist`);
  }
});
