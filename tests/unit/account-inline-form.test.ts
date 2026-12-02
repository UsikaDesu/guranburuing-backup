import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

function loadAccountInlineFormHelpers(): {
  html: string;
  buildAccountFormRequest: (input: Record<string, any>) => any;
} {
  const htmlPath = path.resolve(process.cwd(), 'public', 'dashboard.html');
  const html = fs.readFileSync(htmlPath, 'utf-8');
  const startMarker = 'function buildAccountFormRequest(input)';
  const endMarker = 'function appendAccLoginLogLine(entry)';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error('Could not locate buildAccountFormRequest inside public/dashboard.html');
  }
  const snippet = html.slice(startIdx, endIdx);
  const factory = new Function(`${snippet}\nreturn { buildAccountFormRequest };`);
  return { html, ...factory() };
}

describe('Dashboard Accounts View - Inline Left Form & Login Log Right Panel', () => {
  const { html, buildAccountFormRequest } = loadAccountInlineFormHelpers();

  it('1. keeps right panel strictly for login logs while placing inline form & add-account card on the left', () => {
    const accountsStart = html.indexOf('<section id="accounts-view"');
    const systemStart = html.indexOf('<section id="system-view"');
    expect(accountsStart).toBeGreaterThan(-1);
    expect(systemStart).toBeGreaterThan(accountsStart);
    const accountsHtml = html.slice(accountsStart, systemStart);

    const logPanelIdx = accountsHtml.indexOf('class="panel acc-log-panel"');
    expect(logPanelIdx).toBeGreaterThan(-1);
    const leftPanelHtml = accountsHtml.slice(0, logPanelIdx);
    const rightPanelHtml = accountsHtml.slice(logPanelIdx);

    expect(leftPanelHtml).toContain('id="acc-cards-list"');
    expect(leftPanelHtml).toContain('id="acc-inline-form-shell"');
    expect(leftPanelHtml).toContain('id="acc-manage-form"');
    expect(leftPanelHtml).toContain('id="acc-auto-cred-wrap"');
    expect(rightPanelHtml).toContain('id="acc-login-log-box"');
    expect(rightPanelHtml).not.toContain('id="acc-manage-form"');
    expect(rightPanelHtml).not.toContain('id="acc-inline-form-shell"');

    expect(html).toContain("addCardBtn.id = 'btn-acc-add-card'");
    expect(html).toContain('Klik disini untuk menambah akun');
  });

  it('2. saves email & password during create even when loginMode is "none" so bot can auto-login later', () => {
    const res = buildAccountFormRequest({
      mode: 'create',
      id: 'acc4',
      cdpPort: 9228,
      name: 'Akun Baru',
      service: 'mobage',
      proxy: '',
      enabled: true,
      loginMode: 'none',
      email: 'skyfarer@example.com',
      password: 'secret-password',
      saveCredentials: true,
      windowed: true,
    });

    expect(res.ok).toBe(true);
    expect(res.mode).toBe('create');
    expect(res.createPayload).toMatchObject({
      id: 'acc4',
      loginMode: 'none',
      email: 'skyfarer@example.com',
      password: 'secret-password',
      saveCredentials: true,
    });
  });

  it('3. requires both email and password when creating an account with auto login mode', () => {
    const missingPass = buildAccountFormRequest({
      mode: 'create',
      id: 'acc4',
      cdpPort: 9228,
      loginMode: 'auto',
      email: 'skyfarer@example.com',
      password: '',
      saveCredentials: true,
    });
    expect(missingPass.ok).toBe(false);

    const complete = buildAccountFormRequest({
      mode: 'create',
      id: 'acc4',
      cdpPort: 9228,
      loginMode: 'auto',
      email: 'skyfarer@example.com',
      password: 'secret-password',
      saveCredentials: true,
    });
    expect(complete.ok).toBe(true);
    expect(complete.createPayload.loginMode).toBe('auto');
    expect(complete.createPayload.saveCredentials).toBe(true);
  });

  it('4. rejects half-filled credentials on accounts without saved credentials and accepts full email+password on config-only edit', () => {
    const halfFilled = buildAccountFormRequest({
      mode: 'edit',
      editingId: 'acc1',
      cdpPort: 9225,
      name: 'acc1',
      service: 'mobage',
      loginMode: 'none',
      email: 'skyfarer@example.com',
      password: '',
      saveCredentials: true,
      hasExistingCredentials: false,
    });
    expect(halfFilled.ok).toBe(false);

    const fullCreds = buildAccountFormRequest({
      mode: 'edit',
      editingId: 'acc1',
      cdpPort: 9225,
      name: 'acc1',
      service: 'mobage',
      loginMode: 'none',
      email: 'skyfarer@example.com',
      password: 'secret-password',
      saveCredentials: true,
      hasExistingCredentials: false,
    });
    expect(fullCreds.ok).toBe(true);
    expect(fullCreds.patchPayload.saveCredentials).toBe(true);
    expect(fullCreds.patchPayload.email).toBe('skyfarer@example.com');
    expect(fullCreds.patchPayload.password).toBe('secret-password');
    expect(fullCreds.loginPayload).toBeNull();
  });

  it('5. allows blank password on edit when account already has saved credentials for both "none" and "auto" login', () => {
    const saveOnly = buildAccountFormRequest({
      mode: 'edit',
      editingId: 'acc2',
      cdpPort: 9226,
      name: 'acc2',
      service: 'dmm',
      loginMode: 'none',
      email: 'saved@example.com',
      password: '',
      saveCredentials: true,
      hasExistingCredentials: true,
    });
    expect(saveOnly.ok).toBe(true);
    expect(saveOnly.patchPayload.saveCredentials).toBe(true);
    expect(saveOnly.loginPayload).toBeNull();

    const runAuto = buildAccountFormRequest({
      mode: 'edit',
      editingId: 'acc2',
      cdpPort: 9226,
      name: 'acc2',
      service: 'dmm',
      loginMode: 'auto',
      email: 'saved@example.com',
      password: '',
      saveCredentials: true,
      hasExistingCredentials: true,
      windowed: true,
    });
    expect(runAuto.ok).toBe(true);
    expect(runAuto.loginPayload).toMatchObject({
      mode: 'auto',
      email: 'saved@example.com',
      password: '',
      windowed: true,
    });
  });

  it('6. handles clearing saved credentials cleanly and blocks pairing clearCredentials with auto login', () => {
    const blockedAuto = buildAccountFormRequest({
      mode: 'edit',
      editingId: 'acc1',
      cdpPort: 9225,
      loginMode: 'auto',
      clearCredentials: true,
      hasExistingCredentials: true,
    });
    expect(blockedAuto.ok).toBe(false);

    const cleared = buildAccountFormRequest({
      mode: 'edit',
      editingId: 'acc1',
      cdpPort: 9225,
      name: 'acc1',
      loginMode: 'none',
      clearCredentials: true,
      saveCredentials: true,
      email: 'old@example.com',
      password: 'old',
      hasExistingCredentials: true,
    });
    expect(cleared.ok).toBe(true);
    expect(cleared.patchPayload.clearCredentials).toBe(true);
    expect(cleared.patchPayload.saveCredentials).toBe(false);
    expect(cleared.patchPayload.email).toBe('');
    expect(cleared.patchPayload.password).toBe('');
  });

  it('7. defaults create form to non-blocking login mode "none" and allows empty email & password', () => {
    const fnStart = html.indexOf('function setAccFormCreateMode()');
    const fnEnd = html.indexOf('function setAccFormEditMode(');
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const createFnBody = html.slice(fnStart, fnEnd);
    expect(createFnBody).toContain("elAccLoginModeSelect.value = 'none'");

    for (const loginMode of ['none', 'manual']) {
      for (const saveCredentials of [true, false]) {
        const res = buildAccountFormRequest({
          mode: 'create',
          id: 'acc5',
          cdpPort: 9229,
          name: 'Alt Kosong',
          service: 'mobage',
          loginMode,
          email: '',
          password: '',
          saveCredentials,
          windowed: true,
        });
        expect(res.ok).toBe(true);
        expect(res.createPayload.saveCredentials).toBe(false);
      }
    }
  });

  it('8. removes top-bar btn-refresh-state and reloads page immediately after adding a new account', () => {
    expect(html).not.toContain('btn-refresh-state');
    expect(html).not.toContain('elRefreshBtn');

    const submitStart = html.indexOf("if (built.mode === 'create')");
    const editBranch = html.indexOf('const targetId = built.targetId;', submitStart);
    expect(submitStart).toBeGreaterThan(-1);
    expect(editBranch).toBeGreaterThan(submitStart);
    const createBranchBody = html.slice(submitStart, editBranch);
    expect(createBranchBody).toContain('window.location.reload()');
  });
});
