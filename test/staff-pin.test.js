const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

async function findOpenPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = listener.address().port;
  await new Promise((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve());
  });
  return port;
}

test('new PIN assignments start with 1 while existing PINs remain usable', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'attendance-pin-test-'));
  let server;
  try {
    const port = await findOpenPort();
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const fixtureServer = source.replace('server.listen(3000,', `server.listen(${port},`);
    assert.notEqual(fixtureServer, source, 'fixture server must use its isolated port');
    fs.writeFileSync(path.join(fixture, 'server.js'), fixtureServer);

    const adminPassword = 'isolated-test-password';
    const adminSalt = crypto.randomBytes(16).toString('hex');
    const admin = {
      id: 'TEST-ADMIN',
      username: 'pin-test-admin',
      role: 'admin',
      permissions: ['employees', 'attendance', 'branch'],
      salt: adminSalt,
      hash: crypto.scryptSync(adminPassword, adminSalt, 64).toString('hex')
    };
    const writeJson = (name, value) => fs.writeFileSync(path.join(fixture, name), JSON.stringify(value, null, 2));
    const legacyPin = '2123';
    const legacySalt = crypto.randomBytes(16).toString('hex');
    writeJson('users.json', [admin]);
    writeJson('staff.json', [{
      id: 'LEGACY-PIN',
      name: 'Fixture legacy PIN employee',
      dept: 'Operations',
      branch: 'BR-PIN-TEST',
      team: 'Operations',
      status: 'Present',
      in: '—',
      out: '—',
      pinSalt: legacySalt,
      pinHash: crypto.scryptSync(legacyPin, legacySalt, 64).toString('hex')
    }]);
    writeJson('branches.json', [{ id: 'BR-PIN-TEST', name: 'PIN Test Branch' }]);
    writeJson('teams.json', []);
    writeJson('shifts.json', []);
    writeJson('attendance.json', []);

    server = spawn(process.execPath, [path.join(fixture, 'server.js')], {
      cwd: fixture,
      stdio: 'ignore'
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (server.exitCode !== null) throw new Error('Isolated test server exited before becoming ready');
      try {
        const response = await fetch(`${baseUrl}/api/me`);
        if (response.status === 401) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(ready, 'isolated test server starts');

    const login = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: admin.username, password: adminPassword })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie, 'admin login returns a session cookie');

    async function api(url, method, payload) {
      const response = await fetch(`${baseUrl}${url}`, {
        method,
        headers: {
          Cookie: cookie,
          ...(payload ? { 'Content-Type': 'application/json' } : {})
        },
        ...(payload ? { body: JSON.stringify(payload) } : {})
      });
      return { status: response.status, body: await response.json() };
    }

    async function addStaff(id, pin) {
      return api('/api/staff', 'POST', {
        id,
        name: `Fixture ${id}`,
        dept: 'Operations',
        branch: 'BR-PIN-TEST',
        team: 'Operations',
        pin
      });
    }

    const acceptedPins = [
      ['PIN-INTERNAL-ZERO', '1204'],
      ['PIN-TRAILING-ZERO', '1230'],
      ['PIN-MIN-LENGTH', '1000'],
      ['PIN-MAX-LENGTH', '10000000']
    ];
    for (const [id, pin] of acceptedPins) {
      const result = await addStaff(id, pin);
      assert.equal(result.status, 201, `${pin} should be accepted`);
      assert.equal(result.body.pin, undefined, 'raw PIN is not returned');
      assert.equal(result.body.pinHash, undefined, 'PIN hash is not returned');
    }

    const employeeList = await api('/api/staff', 'GET');
    assert.equal(employeeList.status, 200);
    for (const employee of employeeList.body) {
      assert.equal(employee.pin, undefined, 'employee list does not return the raw PIN');
      assert.equal(employee.pinHash, undefined, 'employee list does not return the PIN hash');
      assert.equal(employee.pinSalt, undefined, 'employee list does not return the PIN salt');
    }

    const storedStaff = () => JSON.parse(fs.readFileSync(path.join(fixture, 'staff.json'), 'utf8'));
    for (const [id, pin] of acceptedPins) {
      const staff = storedStaff().find(person => person.id === id);
      assert.equal(staff.pinHash, crypto.scryptSync(pin, staff.pinSalt, 64).toString('hex'));
    }

    for (const firstDigit of ['0', '2', '3', '4', '5', '6', '7', '8', '9']) {
      const pin = `${firstDigit}123`;
      const result = await addStaff(`INVALID-PREFIX-${firstDigit}`, pin);
      assert.equal(result.status, 400, `PIN beginning with ${firstDigit} should be rejected`);
      assert.equal(result.body.error, 'PIN must start with 1 and contain 4 to 8 digits');
    }
    for (const pin of ['1', '123', '100000000', '1a23']) {
      const result = await addStaff(`INVALID-${pin.length}-${pin.replace(/\D/g, 'x')}`, pin);
      assert.equal(result.status, 400, `${pin} should be rejected`);
    }

    const originalHash = storedStaff().find(person => person.id === 'PIN-INTERNAL-ZERO').pinHash;
    for (const firstDigit of ['0', '2', '3', '4', '5', '6', '7', '8', '9']) {
      const pin = `${firstDigit}123`;
      const result = await api('/api/staff/PIN-INTERNAL-ZERO', 'PUT', {
        id: 'PIN-INTERNAL-ZERO',
        pin
      });
      assert.equal(result.status, 400, `updated PIN beginning with ${firstDigit} should be rejected`);
      assert.equal(result.body.error, 'PIN must start with 1 and contain 4 to 8 digits');
    }
    for (const pin of ['1', '123', '100000000', '1a23']) {
      const result = await api('/api/staff/PIN-INTERNAL-ZERO', 'PUT', {
        id: 'PIN-INTERNAL-ZERO',
        pin
      });
      assert.equal(result.status, 400, `updated PIN ${pin} should be rejected`);
    }
    assert.equal(storedStaff().find(person => person.id === 'PIN-INTERNAL-ZERO').pinHash, originalHash);

    const updatedPin = '1200';
    const update = await api('/api/staff/PIN-INTERNAL-ZERO', 'PUT', {
      id: 'PIN-INTERNAL-ZERO',
      pin: updatedPin
    });
    assert.equal(update.status, 200);
    const updatedStaff = storedStaff().find(person => person.id === 'PIN-INTERNAL-ZERO');
    assert.equal(updatedStaff.pinHash, crypto.scryptSync(updatedPin, updatedStaff.pinSalt, 64).toString('hex'));

    const secret = fs.readFileSync(path.join(fixture, '.qr-secret'));
    const payload = 'BR-PIN-TEST.live';
    const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 32);
    const token = Buffer.from(`${payload}.${signature}`).toString('base64url');
    const listedStaff = await fetch(`${baseUrl}/api/qr/staff?token=${encodeURIComponent(token)}`);
    assert.equal(listedStaff.status, 200, 'the existing employee-name picker endpoint remains available');

    const legacyHash = storedStaff().find(person => person.id === 'LEGACY-PIN').pinHash;
    const legacyCheckin = await api('/api/qr/checkin', 'POST', {
      token,
      staffId: 'LEGACY-PIN',
      pin: legacyPin
    });
    assert.equal(legacyCheckin.status, 200, 'an existing non-1-leading PIN remains usable');
    assert.equal(storedStaff().find(person => person.id === 'LEGACY-PIN').pinHash, legacyHash);

    const wrongPin = await api('/api/qr/checkin', 'POST', {
      token,
      staffId: 'PIN-INTERNAL-ZERO',
      pin: '1999'
    });
    assert.equal(wrongPin.status, 403, 'incorrect PIN remains rejected');
    const updatedCheckin = await api('/api/qr/checkin', 'POST', {
      token,
      staffId: 'PIN-INTERNAL-ZERO',
      pin: updatedPin
    });
    assert.equal(updatedCheckin.status, 200, 'an updated PIN with internal/trailing zeroes authenticates');
    const trailingZeroCheckin = await api('/api/qr/checkin', 'POST', {
      token,
      staffId: 'PIN-TRAILING-ZERO',
      pin: '1230'
    });
    assert.equal(trailingZeroCheckin.status, 200, 'a PIN with a trailing zero authenticates');
    assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, 'attendance.json'), 'utf8')).length, 3);
  } finally {
    if (server && server.exitCode === null) {
      server.kill();
      await new Promise(resolve => server.once('exit', resolve));
    }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('admin PIN inputs require a leading 1 while check-in accepts legacy digit PINs', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const staffInput = html.match(/<input id="staffPin"[^>]*>/)?.[0];
  const qrInput = html.match(/<input id="qrPin"[^>]*>/)?.[0];
  assert.ok(staffInput);
  assert.match(staffInput, /type="password"/);
  assert.match(staffInput, /inputmode="numeric"/);
  assert.match(staffInput, /pattern="1\[0-9\]\{3,7\}"/);
  assert.match(staffInput, /minlength="4"/);
  assert.match(staffInput, /maxlength="8"/);
  assert.match(staffInput, /title="PIN must start with 1 and contain 4 to 8 digits"/);

  assert.ok(qrInput);
  assert.match(qrInput, /pattern="\[0-9\]\{4,8\}"/);
  assert.doesNotMatch(qrInput, /pattern="1\[0-9\]/);
  assert.match(html, /if\(pin\)\{pin\.autocomplete='off';pin\.minLength=4;pin\.maxLength=8\}/);
  assert.match(html, /id="qrStaffSearch"/);
  assert.match(html, /<select id="qrStaffId"/);
  assert.match(html, /\/api\/qr\/staff\?token=/);
});

test('Manage Employee masks PIN entry and never renders PIN values in employee rows', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const staffInput = html.match(/<input id="staffPin"[^>]*>/)?.[0];
  assert.ok(staffInput);
  assert.match(staffInput, /type="password"/);

  const openStart = html.indexOf("function openStaff(id=''){");
  const openEnd = html.indexOf('function closeStaff(){', openStart);
  assert.ok(openStart >= 0 && openEnd > openStart, 'employee edit handler exists');
  const openHandler = html.slice(openStart, openEnd);
  assert.match(openHandler, /getElementById\('staffPin'\)\.value='';/);

  const renderStart = html.indexOf('function renderEmployees(){');
  const renderEnd = html.indexOf('function esc(', renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart, 'employee row renderer exists');
  const elements = {
    employeeSearch: { value: '' },
    deptFilter: { value: 'All' },
    staffRows: { innerHTML: '' },
    employeeCount: { textContent: '' }
  };
  const context = {
    people: [{
      id: 'FIXTURE-EMPLOYEE',
      name: 'Fixture Employee',
      dept: 'Operations',
      branch: 'BR-TEST',
      team: 'Operations',
      shift: '',
      email: '',
      pin: '198765',
      pinHash: 'fixture-hash',
      pinSalt: 'fixture-salt'
    }],
    branches: [],
    esc: value => String(value ?? ''),
    safe: value => String(value ?? ''),
    document: { getElementById: id => elements[id] || null }
  };
  vm.runInNewContext(
    `${html.slice(renderStart, renderEnd)};globalThis.renderEmployees=renderEmployees;`,
    context
  );
  context.renderEmployees();

  assert.doesNotMatch(elements.staffRows.innerHTML, /198765|fixture-hash|fixture-salt/);
});

test('admin staff form submits a valid PIN unchanged as a string', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const start = html.indexOf('async function saveStaff(e){');
  const end = html.indexOf('async function record(', start);
  assert.notEqual(start, -1, 'staff form handler exists');
  assert.notEqual(end, -1, 'staff form handler has a following function');

  const controls = {
    staffOldId: { value: '' },
    staffCode: { value: 'FIXTURE-0123' },
    staffName: { value: 'Fixture Employee' },
    staffTeam: { value: 'Operations' },
    staffBranch: { value: '' },
    staffShift: { value: '' },
    staffEmail: { value: '' },
    staffPin: { value: '1203' },
    staffStatus: { value: 'Present' }
  };
  let submitted;
  const context = {
    document: { getElementById: id => controls[id] },
    people: [],
    fetch: async (url, options) => {
      submitted = { url, method: options.method, body: JSON.parse(options.body) };
      return { ok: true };
    },
    closeStaff() {},
    load: async () => {},
    toast() {}
  };
  vm.runInNewContext(`${html.slice(start, end)};globalThis.submitStaff=saveStaff;`, context);
  await context.submitStaff({ preventDefault() {} });

  assert.equal(submitted.url, '/api/staff');
  assert.equal(submitted.method, 'POST');
  assert.equal(submitted.body.pin, '1203');
  assert.equal(typeof submitted.body.pin, 'string');
});
